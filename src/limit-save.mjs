// A save of the cell limits answers within 1 s while a job holds the database's write lock. The save runs against a recorder: its reads
// are real, its writes are kept in order. They land in one transaction when the lock is free within a short try; otherwise they stay
// queued, the save is confirmed, and a timer lands them as soon as the lock frees. A save that is refused throws before it records
// anything, so nothing is queued and the old value stands.
const BUSY = /locked|busy/i;
const WRITES = new Set(['slotAdd', 'kvDelete', 'clearAlarm', 'alarm']);
export function limitSaver(db, { log = () => {}, tryMs = 50, retryMs = 200 } = {}) {
  const queue = []; // each entry: a list of [method, args] writes
  let timer = null;
  const land = writes => db.busyFor(tryMs, () => db.tx(() => { for (const [m, a] of writes) db[m](...a); }));
  const flush = () => {
    timer = null;
    while (queue.length) {
      try { land(queue[0]); queue.shift(); } catch (e) {
        if (BUSY.test(e?.message ?? '')) break;
        queue.shift(); log('limit save dropped', e?.message);
      }
    }
    if (queue.length) timer = setTimeout(flush, retryMs).unref();
  };
  return {
    pending: () => queue.length,
    // fn(recorder) does the save and answers its result; the writes it made land now or when the lock frees.
    run(fn) {
      const writes = [];
      const rec = new Proxy(db, { get: (t, p) => {
        const v = t[p];
        if (typeof v !== 'function') return v;
        if (WRITES.has(p)) return (...a) => { writes.push([p, a]); };
        if (p === 'kvJson') return (...a) => { if (a.length > 1) { writes.push([p, a]); return undefined; } return v.apply(t, a); };
        return v.bind(t);
      } });
      const out = fn(rec);
      if (!writes.length) return out;
      if (queue.length) { queue.push(writes); if (!timer) timer = setTimeout(flush, 0).unref(); return out; }
      try { land(writes); } catch (e) {
        if (!BUSY.test(e?.message ?? '')) throw e;
        queue.push(writes); timer = setTimeout(flush, retryMs).unref();
      }
      return out;
    },
  };
}
