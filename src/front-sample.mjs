import { sleep as timeSleep } from './time.mjs';
// The live sample of the `reader` change (src/trial.mjs), taken in the helper thread of the front process (src/front-helper.mjs).
//
// The sampler holds a board the way a window does: one full read, then every stream message applied to it. At most once in
// `everyMs`, and only when the board's change number moved since the last sample, it reads the whole list on a fresh connection with
// nothing kept and compares that read with the held board. A reading is good when no row differs and the held board was at most
// BEHIND_MS behind the engine's board. Every sample is a real case: one that finds the board unchanged gives none.
export const BEHIND_MS = 2000;

// One reading from the difference count and how long the held board has lagged the board's change number.
export function judge({ differences, heldChange, boardChange, behindSince, now }) {
  const behindMs = heldChange >= boardChange || behindSince == null ? 0 : now - behindSince;
  return { ok: differences === 0 && behindMs <= BEHIND_MS, differences, behindMs, detail: `${differences} difference(s) between the held board and a full read, ${behindMs} ms behind the board` };
}

// How many rows differ between the held map and the rows of a full read (a row missing on either side counts).
export function countDifferences(held, rows) {
  const ids = new Set(rows.map(r => r.id));
  return rows.filter(r => JSON.stringify(r) !== JSON.stringify(held.get(r.id))).length + [...held.keys()].filter(id => !ids.has(id)).length;
}

// A list read in pages, every page at one change number: a board that moves between two pages would shift rows from one page to the
// next, and the read would hold a row twice or not at all. `page(offset)` gives { change, rows }. It reads again up to `tries` times
// and then gives the last read as it is.
export async function readConsistent(page, size = 1000, tries = 5) {
  let rows, change;
  for (let t = 0; t < tries; t++) {
    rows = []; change = null;
    let steady = true;
    for (;;) {
      const a = await page(rows.length);
      if (change !== null && a.change !== change) steady = false;
      change = a.change; rows.push(...a.rows);
      if (a.rows.length < size) break;
    }
    if (steady) break;
  }
  return { rows, change };
}

// `read()` gives { rows, change } from a fresh connection; `peek()` gives the board's change number alone.
export function createSampler({ read, peek, now = Date.now, sleep = timeSleep, pollMs = 100 }) {
  const s = { held: new Map(), heldChange: 0, behindSince: null, last: null };
  s.fill = async () => { const { rows, change } = await read(); s.held = new Map(rows.map(r => [r.id, r])); s.heldChange = change; };
  // One stream message, as a window applies it: `ticket` sets a row; `board` and `reset` read the list again.
  // One message at a time, in the order they came: a read for a `board` message must not end after a later `ticket` message and overwrite it.
  let queue = Promise.resolve();
  s.apply = (id, event, data) => (queue = queue.catch(() => {}).then(() => step(id, event, data)));
  // The stream came back after a drop: rows that changed while it was down reached no message, so the held board is read again, in order with the messages.
  s.resync = () => (queue = queue.catch(() => {}).then(() => s.fill()));
  const step = async (id, event, data) => {
    if (event === 'ticket') { s.held.set(data.id, data); s.heldChange = Math.max(s.heldChange, Number(id) || 0); }
    else if (event === 'board' || event === 'reset') await s.fill();
    else if (Number(id) > s.heldChange) s.heldChange = Number(id);
  };
  // A sample, or null when the board did not change since the last one. While the held board is behind it waits up to BEHIND_MS for the
  // stream to arrive; a row that still differs, or a board behind for longer, is a bad reading.
  s.sample = async () => {
    const board = await peek();
    await queue.catch(() => {});
    if (board === s.last) return null;
    if (board > s.heldChange && s.behindSince == null) s.behindSince = now();
    let full, d;
    for (;;) {
      full = await read(); d = countDifferences(s.held, full.rows);
      if (d === 0 || s.behindSince == null || now() - s.behindSince > BEHIND_MS) break;
      await sleep(pollMs);
    }
    const r = judge({ differences: d, heldChange: s.heldChange, boardChange: full.change, behindSince: s.behindSince, now: now() });
    if (s.heldChange >= full.change) s.behindSince = null;
    s.last = full.change;
    return r;
  };
  return s;
}
