import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTree } from '../adapters/exec.mjs';

// A 3-byte character (the euro sign) written in two chunks must come back whole on both streams.
const script = `const b = Buffer.from('a\\u20acb');
for (const s of [process.stdout, process.stderr]) s.write(b.subarray(0, 2));
setTimeout(() => { for (const s of [process.stdout, process.stderr]) s.write(b.subarray(2)); }, 100);`;

test('a multi-byte character split across two chunks stays whole', async () => {
  const chunks = [];
  const out = await runTree(process.execPath, ['-e', script], { onStdout: d => chunks.push(d) }).catch(e => { throw e; });
  assert.equal(out, 'a€b');
  assert.ok(chunks.length >= 2 && chunks.every(Buffer.isBuffer));
  const e = await runTree(process.execPath, ['-e', script + 'process.exitCode=1'], {}).catch(x => x);
  assert.equal(e.err, 'a€b');
});
