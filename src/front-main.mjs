// The front process as a child of the engine (bin/of.mjs, serve): it holds the port and ends with the engine. The engine sends it
// { socket, token, db, web, port } over the channel it was forked with; it answers { bound } once the port is held.
import { createFront } from './front.mjs';
import { trialGuard, trialFile } from './trial.mjs';

process.once('message', ({ socket, token, db, web, port, sampleMs, api }) => {
  // The reader answers only while the trial file says it is on: a difference turns it off there, and the next read goes to the engine.
  const guard = db ? trialGuard({ file: trialFile(db) }) : null;
  const front = createFront({ readerOn: () => { try { return !guard || guard.active('reader'); } catch { return true; } }, socket, token, db, web, sampleMs, api, onReading: r => process.send({ reading: r }), log: m => console.error(`front: ${m instanceof Error ? m.message : m}`) });
  front.once('error', e => { process.send({ failed: e.message }); process.exit(1); });
  front.listen(port, '127.0.0.1', () => { front.start(); process.send({ bound: front.address().port }); });
  const end = () => { try { front.close(); } catch {} process.exit(0); };
  process.on('disconnect', end); // the engine is gone or stopping: the front goes with it
  process.on('SIGTERM', end);
});
