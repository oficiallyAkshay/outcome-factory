import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { loadConfig } from '../src/config.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { github } from '../adapters/github.mjs';
import { serviceFile } from '../adapters/platform/index.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('the Linear adapter turns issues and comments into events', async () => {
  const issue = { identifier: 'T-1', title: 'Do it', sortOrder: -5, updatedAt: 'u1', state: { type: 'unstarted' }, parent: { identifier: 'T-0' }, project: null,
    inverseRelations: { nodes: [{ type: 'blocks', issue: { identifier: 'T-2' } }] }, comments: { nodes: [{ id: 'c1', body: 'go', createdAt: 'u2' }] } };
  const fetchImpl = async () => ({ json: async () => ({ data: { issues: { pageInfo: { hasNextPage: false }, nodes: [issue] } } }) });
  // A cursor from an earlier pull ('u0'): the comment after it becomes a note.
  const cursorFile = join(mkdtempSync(join(tmpdir(), 'of-wire-')), 'c.json');
  writeFileSync(cursorFile, JSON.stringify({ since: 'u0' }));
  const evs = await linear({ apiKey: 'k', team: 'T', fetchImpl, cursorFile }).pull();
  assert.equal(evs.length, 2);
  assert.deepEqual(evs[0].payload.blockers, ['T-2']);
  assert.equal(evs[0].payload.rank, 5);
  assert.equal(evs[1].type, 'note');
});

test('the agent adapter starts from the index file and reads the result line', async () => {
  let seen;
  const run = async (cmd, args, opts) => { seen = { cmd, input: opts.input }; return 'work\nRESULT: branch-x\n'; };
  const out = await cliAgent({ run, output: 'text' }).run({ index: 'index/build.md', ticket: { id: 'T-1' }, outputs: {} });
  assert.equal(seen.cmd, 'claude');
  assert.match(seen.input, /index\/build\.md/);
  assert.equal(out.result, 'branch-x');
});

test('the agent adapter reads a note for what it asks', async () => {
  const run = async () => 'sure: {"kind":"question","text":"what is x"}';
  assert.equal((await cliAgent({ run, output: 'text' }).interpret({ text: 'x?' }, null)).kind, 'question');
});

test('the GitHub adapter arms the merge with squash', async () => {
  const calls = [];
  await github({ repo: 'o/r', run: async (c, a) => { calls.push([c, ...a]); return a.join(' ').includes('headRefOid') ? '{"headRefName":"b","headRefOid":"abc"}' : c === 'git' ? 'abc' : ''; } }).armMerge(4);
  assert.deepEqual(calls.at(-1), ['gh', 'pr', 'merge', '4', '--auto', '--squash', '--match-head-commit', 'abc', '--subject', 'Pull request #4', '--body', '', '--repo', 'o/r']);
});

test('the platform adapter writes a launchd file on macOS and a unit on Linux', () => {
  assert.match(serviceFile({ bin: '/b', config: '/c', home: '/h', os: 'darwin' }).body, /dev\.outcome-factory/);
  assert.match(serviceFile({ bin: '/b', config: '/c', home: '/h', os: 'linux' }).body, /ExecStart/);
});

test('the API serves tickets and takes events with a token', async () => {
  const db = open();
  db.upsertTicket({ id: 'A', source: 't', job: 'build' });
  const srv = createApi(db, { token: 's' }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  assert.equal((await (await fetch(`${base}/api/tickets`, { headers: { authorization: 'Bearer s' } })).json())[0].id, 'A');
  assert.equal((await fetch(`${base}/api/events`, { method: 'POST', body: '{}' })).status, 401);
  const r = await fetch(`${base}/api/events`, { method: 'POST', headers: { authorization: 'Bearer s' }, body: JSON.stringify({ key: 'k', source: 's', type: 'note', ticket: 'A', payload: { text: 'hi' } }) });
  assert.deepEqual(await r.json(), { added: true });
  srv.close();
});

test('the config template loads, and a workflow becomes a runbook', () => {
  const cfg = loadConfig(join(root, 'template/outcome-factory.json'));
  assert.ok(cfg.runbooks.build && cfg.runbooks.audit);
  assert.equal(cfg.runbooks.ship.steps[0].kind, 'workflow');
});

test('the CLI inits a config, takes an event, and shows status', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  const cli = (...a) => execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: dir, encoding: 'utf8' });
  cli('init', '.');
  assert.ok(existsSync(join(dir, 'outcome-factory.json')));
  cli('event', JSON.stringify({ key: 'e', source: 'cli', type: 'ticket.upsert', payload: { id: 'X-1', source: 'cli', job: 'build', outcome: 'o' } }));
  assert.match(cli('status'), /tickets 0/);
});

test('of --help and -h print the usage line, the same as of help', () => {
  const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
  for (const flag of ['--help', '-h', 'help']) {
    const out = execFileSync(process.execPath, ['--no-warnings', bin, flag], { encoding: 'utf8' });
    assert.match(out, /^outcome-factory init/);
  }
});
