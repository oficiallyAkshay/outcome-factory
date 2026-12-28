import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { jobAsk, jobRepos, jobSheet } from '../adapters/agent/remote.mjs';
import { runnerVersion } from '../src/sheets.mjs';

const fake = (code, text) => (cmd, args, opts) => {
  const c = new EventEmitter(); c.stdout = new EventEmitter(); c.kill = () => {}; c.args = args; c.opts = opts;
  fake.last = c;
  setImmediate(() => { c.stdout.emit('data', text); c.emit('close', code); });
  return c;
};

test('the spawn body of the job commands exists once', () => {
  const body = /c\.stdout\.on\('data'/g;
  assert.equal((readFileSync(new URL('../adapters/agent/remote.mjs', import.meta.url), 'utf8').match(body) ?? []).length, 1);
  assert.equal((readFileSync(new URL('../src/sheets.mjs', import.meta.url), 'utf8').match(body) ?? []).length, 0);
});

test('the four callers answer through the one helper', async () => {
  const cmd = ['job'];
  assert.deepEqual(await jobAsk({ cmd, verb: 'status', id: 'x', spawner: fake(0, 'running') }), { code: 0, out: 'running' });
  assert.equal(fake.last.opts.env.OF_WAIT_MS, '30000');
  assert.deepEqual(await jobRepos({ cmd, spawner: fake(0, 'a, b\nc') }), ['a', 'b', 'c']);
  assert.equal(await jobRepos({ cmd, spawner: fake(1, 'a') }), null);
  assert.deepEqual(await jobSheet({ cmd, host: 'h', spawner: fake(0, '{}') }), { code: 0, out: '{}' });
  assert.deepEqual(fake.last.args, ['sheet', '--host', 'h']);
  assert.equal(await runnerVersion(cmd, { spawner: fake(0, '1.2\nmore') }), '1.2');
});
