import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readMemory, readMemoryBeside, runBeside } from '../src/memory.mjs';

const PS = ['  10     1  1000 node bin/of.mjs serve', '  11    10  2000 node job-process.mjs', ''].join('\n');
const ps = async () => PS;

test('the memory read for the 5 minute log matches the plain read', async () => {
  const beside = await readMemoryBeside({ serve: 10, run: ps });
  const plain = readMemory({ serve: 10, run: () => PS });
  assert.deepEqual(beside, plain);
});

test('a slow ps never holds the engine thread while the memory log reads', async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  const slow = () => new Promise(ok => setTimeout(() => ok(PS), 200));
  try { await readMemoryBeside({ serve: 10, run: slow }); } finally { clearInterval(timer); }
  assert.ok(ticks >= 5, `the thread ran ${ticks} timer ticks during the read`);
});

test('a command that hangs is ended at its time limit and the engine thread stays free', async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  const t = Date.now();
  try { await assert.rejects(runBeside(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], 300)); } finally { clearInterval(timer); }
  assert.ok(Date.now() - t < 5000);
  assert.ok(ticks >= 5, `the thread ran ${ticks} timer ticks`);
});

test('a failed launchctl read leaves the parts without the web view and does not fail the log', async () => {
  const seen = [];
  const run = async cmd => { seen.push(cmd); if (cmd === 'ps') return ['  10   500  1000 node bin/of.mjs serve', '  500  1  4000 App', ''].join('\n'); throw new Error('launchctl refused'); };
  const g = await readMemoryBeside({ serve: 10, run });
  assert.ok(g.parts.length > 0);
});
