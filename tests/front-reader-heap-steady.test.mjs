// A reader thread of the front holds one list of the board and nothing of an old build: through 60 list builds with writes between them on a
// board of the live size, it is not stopped for its memory (256 MB, THREAD_LIMITS of src/front.mjs) and its heap after the 60th build is at
// most 10 percent above its heap after the 10th. A list is also never kept in a copy for each page size a window asks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

test('a reader holds the same heap after 60 list builds as after 10, and keeps a bounded count of pages', { timeout: 240_000 }, async () => {
  const w = new Worker(new URL('./fixtures/reader-heap-worker.mjs', import.meta.url), { workerData: { builds: 60 }, resourceLimits: { maxYoungGenerationSizeMb: 16, maxOldGenerationSizeMb: 256 } });
  const r = await new Promise((ok, no) => { w.once('message', ok); w.once('error', no); w.once('exit', c => no(new Error(`the reader ended with code ${c}`))); });
  console.log(`heap after 10 builds ${(r.at10 / 1e6).toFixed(1)} MB, after 60 ${(r.at60 / 1e6).toFixed(1)} MB, lists ${r.lists}, pages ${r.kept.pages}`);
  assert.ok(r.at60 <= r.at10 * 1.1, 'the heap after the 60th build is at most 10 percent above the 10th');
  assert.equal(r.lists, 1, 'one list is held, never the one before it');
  assert.ok(r.kept.pages <= 24, `pages of 100 sizes: ${r.kept.pages} kept`);
});
