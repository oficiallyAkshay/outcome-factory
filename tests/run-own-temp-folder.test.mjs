import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { runTmpPath } from '../adapters/agent/run-tmp.mjs';

const sample = readFileSync(new URL('./fixtures/claude-stream.jsonl', import.meta.url), 'utf8');
const ticket = { id: 'T-1', title: 'Do it' };
let root, was;
before(() => { root = mkdtempSync(join('/tmp', 'of-t-')); was = process.env.OF_RUN_TMP_ROOT; process.env.OF_RUN_TMP_ROOT = root; });
after(() => { if (was === undefined) delete process.env.OF_RUN_TMP_ROOT; else process.env.OF_RUN_TMP_ROOT = was; rmSync(root, { recursive: true, force: true }); });

// One run of the agent with a fake command; `during` sees the child's environment while it runs.
async function step(runId, during = () => {}) {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  const seen = [];
  const agent = cliAgent({ run: async (cmd, args, opts) => { seen.push(opts.env); await during(opts.env); return sample; } });
  await agent.run({ db, run: runId, step: { id: 'build' }, index: 'index/build.md', ticket, outputs: {} });
  return { agent, env: seen[0] };
}

test('the child gets a folder of its own as TMPDIR, inside the root, with a short path', async () => {
  const { env } = await step('run-a');
  assert.equal(env.TMPDIR, runTmpPath('run-a', root));
  assert.equal(env.CLAUDE_CODE_TMPDIR, env.TMPDIR);
  assert.ok(existsSync(env.TMPDIR));
  assert.ok(`${env.TMPDIR}/s.sock`.length < 104);
});

for (const [name, done] of [['done', true], ['failed', false], ['killed', false]]) {
  test(`a run that is ${name} leaves no temp folder`, async () => {
    const id = `run-${name}`;
    const { agent, env } = await step(id);
    writeFileSync(join(env.TMPDIR, 'left'), 'x');
    await agent.finish({ run: id, done, ticket });
    assert.equal(existsSync(env.TMPDIR), false);
  });
}

test('a run cut off by an engine restart: the next start removes the folders of runs that are not open, keeps the open ones', async () => {
  const gone = (await step('run-cut')).env.TMPDIR, open1 = (await step('run-waits')).env.TMPDIR;
  const agent = cliAgent({ run: async () => sample });
  agent.sweepTmp(['run-waits']);
  assert.equal(existsSync(gone), false);
  assert.equal(existsSync(open1), true);
  agent.sweepTmp([]);
});

test('a resumed run finds the files it left; a save keeps the folder', async () => {
  const first = await step('run-resume', env => writeFileSync(join(env.TMPDIR, 'note'), 'kept'));
  await first.agent.save?.({ run: 'run-resume', ticket });
  let text;
  const second = await step('run-resume', env => { text = readFileSync(join(env.TMPDIR, 'note'), 'utf8'); });
  assert.equal(text, 'kept');
  await second.agent.finish({ run: 'run-resume', ticket });
  assert.equal(existsSync(second.env.TMPDIR), false);
});

test('a shell mktemp -d and a node mkdtemp both land in the run folder', async () => {
  let out;
  const { env } = await step('run-mk', env => {
    const e = { PATH: env.PATH, TMPDIR: env.TMPDIR, HOME: process.env.HOME };
    const sh = execFileSync('sh', ['-c', 'mktemp -d; mktemp; mktemp -d -t pre'], { env: e, encoding: 'utf8' }).trim().split('\n');
    const node = execFileSync(process.execPath, ['-e', "const os=require('os'),fs=require('fs'),p=require('path');process.stdout.write(fs.mkdtempSync(p.join(os.tmpdir(),'x-')))"], { env: e, encoding: 'utf8' });
    out = { sh, node };
  });
  const base = realpathSync(env.TMPDIR);
  for (const p of [...out.sh, out.node]) assert.ok(realpathSync(p).startsWith(base + sep), `${p} is in ${base}`);
});

test('a socket made in the run folder accepts a connection', async () => {
  const { env } = await step('run-sock', async env => {
    const path = join(env.TMPDIR, 'a.sock');
    const server = createServer(c => c.end('hi'));
    await new Promise(r => server.listen(path, r));
    const got = await new Promise((res, rej) => { const c = connect(path); let t = ''; c.on('data', d => { t += d; }); c.on('end', () => res(t)); c.on('error', rej); });
    server.close();
    assert.equal(got, 'hi');
  });
  assert.ok(env.TMPDIR.length < 60);
});
