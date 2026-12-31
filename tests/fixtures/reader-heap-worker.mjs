// A reader of the live board's size, in a thread with the front's memory limits: builds the list 60 times with writes between the builds and
// reads pages of many sizes after each, and tells the heap after the 10th and the 60th build and the lists and pages it keeps.
import { workerData, parentPort } from 'node:worker_threads';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createApi } from '../../src/api.mjs';
import { board } from './load-board.mjs';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');
const dir = mkdtempSync(join(tmpdir(), 'of-heap-')), sock = join(dir, 's');
const { db, cards } = board(join(dir, 'b.db'));
const api = createApi(db, { token: 't', lanes: [{ id: 'm', catchAll: true, slots: 8 }], slots: 8 });
await new Promise(ok => api.listen(sock, ok));
const call = (path, h = {}) => new Promise(ok => { const r = request({ socketPath: sock, path, headers: { authorization: 'Bearer t', host: '127.0.0.1', ...h } }, res => { res.resume(); res.on('end', ok); }); r.end(); });
const held = { 'x-held-ok': '5000', 'x-saved': '0' };
const heap = () => { gc(); return process.memoryUsage().heapUsed; };
const out = {};
for (let i = 1; i <= workerData.builds; i++) {
  for (const id of cards.slice(0, 8)) db.upsertTicket({ id, source: 'test', title: `moved ${i}`, job: 'build' });
  api.warmList();
  for (const [o, l] of [[0, 40], [i, 200 + i], [0, 500]]) await call(`/api/tickets?limit=${l}&offset=${o}`, held);
  if (i === 10) out.at10 = heap();
  if (i === 30) out.lists = api.keptLists().lists; // right after a build and its page reads
}
out.at60 = heap();
for (let l = 100; l < 200; l++) await call(`/api/tickets?limit=${l}&offset=0`, held); // 100 page sizes of one list
out.kept = api.keptLists();
api.close(); api.closeAllConnections?.(); db.close(); rmSync(dir, { recursive: true, force: true });
parentPort.postMessage(out);
