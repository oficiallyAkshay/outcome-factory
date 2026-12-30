// The ticket reader of the front process (src/front.mjs): a thread of its own that answers a read of one ticket (GET /api/tickets/:id)
// from the database alone. It is the API of src/api.mjs on its own connection, with no engine memory (the layout, the pause and the
// previews come from the record of src/engine-facts.mjs), so the read never waits for a pass, a sum or a lock the engine's thread
// holds: a read of a ticket the front has not kept, and one right after a save, are answered here, by the board as the database
// holds it now. It writes nothing: a read of the API never writes.
import { parentPort, workerData } from 'node:worker_threads';
import { open } from './db.mjs';
import { createApi } from './api.mjs';

const { db: file, token, socket, api: given = {} } = workerData;
let db = null, server = null;
try {
  db = open(file, { job: true, log: () => {} });
  server = createApi(db, { token, log: () => {}, ...given });
  server.once('error', e => parentPort.postMessage({ type: 'failed', error: e.message }));
  server.listen(socket, () => parentPort.postMessage({ type: 'up' }));
} catch (e) { parentPort.postMessage({ type: 'failed', error: e.message }); }

parentPort.on('message', m => {
  if (m.type !== 'stop') return;
  try { server?.close(); } catch {}
  try { db?.close(); } catch {}
  process.exit(0);
});
