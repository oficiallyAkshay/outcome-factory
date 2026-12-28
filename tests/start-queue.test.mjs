import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startQueue } from '../src/start-queue.mjs';

test('tasks run one after another, after a first pause and a rest each', async () => {
  const log = [];
  const wait = ms => { log.push(`wait ${ms}`); return Promise.resolve(); };
  let running = 0, most = 0;
  const task = name => async () => { running++; most = Math.max(most, running); await Promise.resolve(); log.push(name); running--; };
  await startQueue([task('a'), task('b')], { firstMs: 7, gapMs: 3, wait }).done;
  assert.deepEqual(log, ['wait 7', 'a', 'wait 3', 'b', 'wait 3']);
  assert.equal(most, 1);
});

test('a task that throws leaves the next one running', async () => {
  const ran = [];
  const q = startQueue([async () => { throw new Error('x'); }, async () => ran.push('b')], { firstMs: 0, gapMs: 0, wait: () => Promise.resolve() });
  const err = console.error; console.error = () => {};
  try { await q.done; } finally { console.error = err; }
  assert.deepEqual(ran, ['b']);
});

test('close stops the queue before its next task', async () => {
  const ran = [];
  let q;
  q = startQueue([async () => { ran.push('a'); q.close(); }, async () => ran.push('b')], { firstMs: 0, gapMs: 0, wait: () => Promise.resolve() });
  await q.done;
  assert.deepEqual(ran, ['a']);
});

test('a task that never ends is given up after its limit, so the next one runs', async () => {
  const ran = [];
  const err = console.error; console.error = () => {};
  try {
    const q = startQueue([() => new Promise(() => {}), async () => ran.push('b')], { firstMs: 0, gapMs: 0, taskMs: 20, wait: () => Promise.resolve() });
    await q.done;
  } finally { console.error = err; }
  assert.deepEqual(ran, ['b']);
});
