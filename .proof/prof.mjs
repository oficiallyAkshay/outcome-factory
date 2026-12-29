import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { open } from '../src/db.mjs'; import { createApi } from '../src/api.mjs'; import { settleUnneeded } from '../src/questions.mjs';
import { board, JOBS } from '../tests/fixtures/load-board.mjs';
import { peerRun } from '../src/caller.mjs';
const dir = mkdtempSync(join(tmpdir(), 'pf-')), path = join(dir, 'w.db');
const { db: m, cards } = board(path); m.close(); const db = open(path, { log: () => {} }); settleUnneeded(db); db.board();
const lanes = [{ id: 'm', catchAll: true, slots: JOBS }];
const srv = createApi(db, { token: 't', lanes, slots: JOBS, log: () => {} }).listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
const url = `http://127.0.0.1:${srv.address().port}/api`; let n = 0;
const call = async (method, p, b) => { const t = performance.now(); const r = await fetch(url + p, { method, headers: { authorization: 'Bearer t' }, body: JSON.stringify(b) }); await r.text(); return [r.status, Math.round(performance.now() - t)]; };
let t = performance.now(); await peerRun(55555); console.log('peerRun', Math.round(performance.now() - t));
for (let i = 0; i < 3; i++) {
  db.addEntry({ ticket: cards[1], kind: 'question', round: 100 + i, key: `q${i}`, body: { text: 'Q', choices: [{ label: 'a', description: 'x' }] } });
  console.log('answer', await call('POST', `/tickets/${cards[1]}/answer`, { round: 100 + i, choice: 'a' }));
  db.addEntry({ ticket: cards[2], kind: 'note', key: `n${i}`, body: { text: 'x' } });
  console.log('place', await call('PUT', '/outcomes/G-5/place', { order: i }));
}
process.exit(0);
