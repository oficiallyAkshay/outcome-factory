// The front process as a child of the engine (bin/of.mjs, serve): it holds the port and ends with the engine. The engine sends it
// { socket, token, db, web, port } over the channel it was forked with; it answers { bound } once the port is held.
import { createFront } from './front.mjs';

process.once('message', ({ socket, token, db, web, port, sampleMs }) => {
  let active = true; // the engine sends { off: true } when a bad reading switched the change off
  process.on('message', m => { if (m?.off) active = false; else if (m?.on) active = true; });
  const front = createFront({ socket, token, db, web, sampleMs, on: () => active, onReading: r => process.send({ reading: r }), log: m => console.error(`front: ${m instanceof Error ? m.message : m}`) });
  front.once('error', e => { process.send({ failed: e.message }); process.exit(1); });
  front.listen(port, '127.0.0.1', () => { front.start(); process.send({ bound: front.address().port }); });
  const end = () => { try { front.close(); } catch {} process.exit(0); };
  process.on('disconnect', end); // the engine is gone or stopping: the front goes with it
  process.on('SIGTERM', end);
});
