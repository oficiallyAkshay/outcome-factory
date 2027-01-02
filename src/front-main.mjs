// The front process as a child of the engine (bin/of.mjs, serve): it holds the port and ends with the engine. The engine sends it
// { socket, token, db, web, port } over the channel it was forked with; it answers { bound } once the port is held.
import { request } from 'node:http';
import { createFront } from './front.mjs';
import { trialGuard, trialFile } from './trial.mjs';

// An engine that ends or restarts leaves the front answering for a short while: the reads of the window still get the held copies (the front marks them stale), never a refused
// connection, and the front ends at once when an engine answers again on the socket (the next front waits for the port up to BIND_WAIT_MS).
export const MEMORY_EVERY_MS = 5000, STAY_MS = 6000, BIND_WAIT_MS = 8500, PROBE_MS = 250;

process.once('message', ({ socket, token, db, web, port, sampleMs, api }) => {
  // The reader answers only while the trial file says it is on: a difference turns it off there, and the next read goes to the engine.
  const guard = db ? trialGuard({ file: trialFile(db) }) : null;
  const front = createFront({ readerOn: () => { try { return !guard || guard.active('reader'); } catch { return true; } }, socket, token, db, web, sampleMs, api, onReading: r => { try { process.send(({ reading: r })); } catch {} }, log: m => console.error(`front: ${m instanceof Error ? m.message : m}`) });
  // A stray fault in the front process is told to the engine and survived: a read proxy that ends for one rejected promise sends every read to the engine until it starts again.
  // It survives a few faults, never a loop of them: a fault with no engine to tell, or the sixth in a minute, ends the process as before.
  const faults = [];
  const fault = e => {
    const m = String(e?.stack ?? e?.message ?? e).split('\n').slice(0, 3).join(' | '), t = Date.now();
    while (faults.length && t - faults[0] > 60_000) faults.shift();
    faults.push(t);
    try { console.error(`front: ${faults.length > 5 || !process.connected ? 'ended by' : 'survived'} a fault: ${m}`); } catch {}
    if (faults.length > 5 || !process.connected) return process.exit(1);
    try { process.send({ fault: m }); } catch {}
  };
  process.on('uncaughtException', fault); process.on('unhandledRejection', fault);
  // Its memory goes to the engine every 5 seconds, so the engine can say how much the front process held when it died.
  setInterval(() => { try { const u = process.memoryUsage(); process.send({ memory: { rss: u.rss, heapUsed: u.heapUsed, external: u.external } }); } catch {} }, MEMORY_EVERY_MS).unref();
  const end = () => { try { front.close(); } catch {} process.exit(0); };
  const started = Date.now();
  const bind = () => {
    front.once('error', e => {
      // The front of the engine that went away still holds the port for its stay time: wait for it to let go.
      if (e.code === 'EADDRINUSE' && Date.now() - started < BIND_WAIT_MS) return void setTimeout(bind, 200);
      process.send({ failed: e.message }); process.exit(1);
    });
    front.listen(port, '127.0.0.1', () => { front.start(); process.send({ bound: front.address().port }); });
  };
  bind();
  const engineAnswers = () => new Promise(ok => {
    const up = request({ socketPath: socket, path: '/api/version', method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${token}` } }, a => { a.resume(); ok(a.statusCode === 200); });
    up.on('error', () => ok(false)); up.setTimeout(1000, () => up.destroy()); up.end();
  });
  process.on('disconnect', () => { // the engine is gone or stopping: the front goes with it, after its stay
    const until = Date.now() + STAY_MS;
    const look = async () => { if (Date.now() >= until || await engineAnswers()) return end(); setTimeout(look, PROBE_MS); };
    setTimeout(look, PROBE_MS * 2);
  });
  process.on('SIGTERM', end);
});
