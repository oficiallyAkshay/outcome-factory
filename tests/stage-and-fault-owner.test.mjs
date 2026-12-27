import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STAGES, WRITE_STAGES, LIVE_STAGES, faultOf } from '../src/stage.mjs';
import { WRITES } from '../adapters/tracker/core.mjs';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('the stage lists are defined once, in stage.mjs', () => {
  assert.deepEqual(WRITE_STAGES, ['ready', 'running', 'waiting', 'done', 'stopped']);
  assert.deepEqual(LIVE_STAGES, ['new', 'ready', 'running', 'waiting']);
  assert.equal(WRITES, WRITE_STAGES);
  assert.ok(WRITE_STAGES.every(s => STAGES.includes(s)));
  assert.doesNotMatch(read('src/config.mjs'), /const WRITE_STAGES/);
  assert.doesNotMatch(read('src/may-host.mjs'), /\['new', 'ready'/);
});

test('the outage hold reads faults through faultOf, as the alarm does', () => {
  assert.doesNotMatch(read('src/controller.mjs'), /const faultKey = o => String/);
  assert.match(read('src/controller.mjs'), /faultKey = o => faultOf\(o\.error\)/);
  assert.equal(faultOf('TKT-12: 3 runs are stuck'), faultOf('KEY-9: 40 runs are stuck'));
});
