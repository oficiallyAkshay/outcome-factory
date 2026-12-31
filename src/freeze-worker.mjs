// The thread that watches the main thread (src/freeze-recorder.mjs). It does not freeze with the engine: it reads the beat the main
// thread writes every `beatMs`, and when the beat stops for longer than `thresholdMs` it asks the main thread for its stack (the
// inspector pauses the main thread at its next safe point, the worker reads the frames and lets it go). When the beat comes back it
// writes one line: the start, the true length, the stack, the jobs that were running and the minute of the hour.
import { workerData, parentPort } from 'node:worker_threads';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';

const { shared, file, thresholdMs, beatMs, pollMs, keepBytes } = workerData;
const beat = new Float64Array(shared);
const jobs = new Map();
let last = beat[0], stack = null, asking = false, during = null; // during: the jobs running when the block was first seen, before the main thread's own end of job messages arrive

parentPort.on('message', m => { if (m?.job) { if (m.on) jobs.set(m.job, (jobs.get(m.job) ?? 0) + 1); else if ((jobs.get(m.job) ?? 0) > 1) jobs.set(m.job, jobs.get(m.job) - 1); else jobs.delete(m.job); } });

const frameText = f => {
  const url = String(f.url ?? '').replace(/^file:\/\//, '');
  const at = url.includes('/node_modules/') || !url ? url : url.split('/').slice(-2).join('/');
  return `${f.functionName || '(anonymous)'} (${at}:${(f.location?.lineNumber ?? f.lineNumber ?? 0) + 1})`;
};

// One pause of the main thread for its stack. The main thread may be inside a native call (a database read); it then pauses when the call returns.
function ask() {
  if (asking) return; asking = true;
  const s = new Session();
  try { s.connectToMainThread(); } catch { asking = false; return; }
  const done = () => { asking = false; try { s.post('Debugger.disable'); } catch {} try { s.disconnect(); } catch {} };
  s.on('Debugger.paused', ({ params }) => {
    stack = (params.callFrames ?? []).slice(0, 25).map(frameText);
    s.post('Debugger.resume', done);
  });
  s.post('Debugger.enable', e => { if (e) return done(); s.post('Debugger.pause', e2 => { if (e2) done(); }); });
}

function write(line) {
  try {
    appendFileSync(file, `${JSON.stringify(line)}\n`);
    if (statSync(file).size > keepBytes) writeFileSync(file, readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-Math.floor(keepBytes / 800)).join('\n') + '\n');
  } catch {}
}

setInterval(() => {
  const b = beat[0], now = Date.now();
  if (b !== last) {
    const gap = b - last, length = gap - beatMs;
    if (length > thresholdMs) {
      const start = last + beatMs;
      const rec = { start, length, minute: new Date(start).getMinutes(), stack, jobs: during ?? [...jobs.keys()] };
      write(rec); parentPort.postMessage({ freeze: rec });
    }
    last = b; stack = null; during = null;
  } else if (now - last - beatMs > thresholdMs) { during ??= [...jobs.keys()]; if (!stack) ask(); }
}, pollMs);
