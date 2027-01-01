// A ticket-answer save is confirmed within 1 s while a job holds the database's write lock. The write is tried once with no wait; when
// another process holds the lock it stays queued, the save is confirmed at once, and a timer lands it as soon as the lock frees. A same
// answer sent again while it waits is a replay, another one is a conflict: the queue answers for the rounds it holds.
const BUSY = /locked|busy/i;
export function answerSaver(db, { log = () => {}, tryMs = 50, retryMs = 200 } = {}) {
  const queue = []; // each entry: { key, payload, run }
  let timer = null;
  const land = e => db.busyFor(tryMs, () => db.tx(e.run));
  const flush = () => {
    timer = null;
    while (queue.length) {
      try { land(queue[0]); queue.shift(); } catch (e) {
        if (BUSY.test(e?.message ?? '')) break;
        const gone = queue.shift(); log('answer save dropped', gone.key, e?.message);
      }
    }
    if (queue.length) timer = setTimeout(flush, retryMs).unref();
  };
  return {
    pending: () => queue.length,
    // The payload of a queued answer under this key, or undefined.
    waiting: key => queue.find(e => e.key === key)?.payload,
    // Runs `write` now; when the lock is held it is queued and false is answered. Any other fault throws.
    run(key, payload, write) {
      if (!queue.length) {
        try { write(); return true; } catch (e) { if (!BUSY.test(e?.message ?? '')) throw e; }
      }
      queue.push({ key, payload, run: write });
      if (!timer) timer = setTimeout(flush, retryMs).unref();
      return false;
    },
    // Lands what is queued now, for a stop of the engine; what the lock still holds is left for the next start to ask again.
    drain: () => { if (timer) clearTimeout(timer); flush(); if (timer) clearTimeout(timer); timer = null; return queue.length; },
  };
}
