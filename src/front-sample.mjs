import { sleep as timeSleep } from './time.mjs';
// The live sample of the `reader` change (src/trial.mjs), taken in the helper thread of the front process (src/front-helper.mjs).
//
// The sampler holds a board the way a window does: one full read, then every stream message applied to it. At most once in
// `everyMs`, and only when the board's change number moved since the last sample, it reads the whole list on a fresh connection with
// nothing kept and compares that read with the held board. A reading is good when no row differs and the held board was at most
// BEHIND_MS behind the engine's board. Every sample is a real case: one that finds the board unchanged gives none.
export const BEHIND_MS = 2000;
// A row can move with no change number (a clock time that fell due); the engine's stream sends it at its next catch-up (10 s). So a
// difference that stands at the read's own change number gets this long to be sent before it counts as a bad reading.
export const SETTLE_MS = 15_000;

// One reading from the difference count and how long the held board has lagged the board's change number.
export function judge({ differences, heldChange, boardChange, behindSince, now, info = null }) {
  const behindMs = heldChange >= boardChange || behindSince == null ? 0 : now - behindSince;
  return { ok: differences === 0 && behindMs <= BEHIND_MS, differences, behindMs, detail: `${differences} difference(s) between the held board and a full read, ${behindMs} ms behind the board${differences > 0 && info ? `; ${info}` : ''}` };
}

// What differs, in words for the alarm: the rows and fields that differ, and how many rows are only in the read or only held. Without
// it a bad reading says only a count, and each patch that excused one more kind of row had to guess the kind.
export function describeDifferences(held, rows, newer = () => false, show = 5) {
  const ids = new Set(rows.map(r => r.id)), fields = new Map(), changed = [];
  let onlyRead = 0, first = '';
  for (const r of rows) {
    if (newer(r.id)) continue;
    const h = held.get(r.id);
    if (!h) { onlyRead++; continue; }
    if (JSON.stringify(r) === JSON.stringify(h)) continue;
    changed.push(r.id);
    for (const k of new Set([...Object.keys(r), ...Object.keys(h)])) if (JSON.stringify(r[k]) !== JSON.stringify(h[k])) {
      fields.set(k, (fields.get(k) ?? 0) + 1);
      // The first differing field of the first differing row, both values: it names the kind of change the stream did not carry.
      first ||= `; first: ${r.id} ${k} held ${JSON.stringify(h[k])?.slice(0, 80)} read ${JSON.stringify(r[k])?.slice(0, 80)}`;
    }
  }
  const onlyHeld = [...held.keys()].filter(id => !ids.has(id) && !newer(id)).length;
  const top = [...fields].sort((x, y) => y[1] - x[1]).slice(0, show).map(([k, n]) => `${k} x${n}`);
  return `${changed.length} row(s) differ${top.length ? ` in ${top.join(', ')}` : ''}${changed.length ? ` (${changed.slice(0, show).join(', ')}${changed.length > show ? ', ...' : ''})` : ''}, ${onlyRead} only in the read, ${onlyHeld} only held${first}`;
}

// Every difference as its own entry: the route, the ticket id, the field, the held value and the value of the full read. A row only
// held or only in the read gives one entry with the field `(row)`. At most `max` entries, so a torn board never fills a disk.
export function listDifferences(held, rows, newer = () => false, max = 1000, route = '/api/tickets') {
  const out = [], cut = v => { const t = JSON.stringify(v); return t === undefined ? null : t.length > 200 ? `${t.slice(0, 200)}...` : t; };
  const ids = new Set(rows.map(r => r.id));
  for (const r of rows) {
    if (newer(r.id)) continue;
    const h = held.get(r.id);
    if (!h) { out.push({ route, ticket: r.id, field: '(row)', held: null, full: 'a row' }); continue; }
    if (JSON.stringify(r) === JSON.stringify(h)) continue;
    for (const k of new Set([...Object.keys(r), ...Object.keys(h)])) if (JSON.stringify(r[k]) !== JSON.stringify(h[k])) out.push({ route, ticket: r.id, field: k, held: cut(h[k]), full: cut(r[k]) });
  }
  for (const id of held.keys()) if (!ids.has(id) && !newer(id)) out.push({ route, ticket: id, field: '(row)', held: 'a row', full: null });
  return out.slice(0, max);
}

// How many rows differ between the held map and the rows of a full read (a row missing on either side counts).
// `newer(id)` says the held row came after the read: a row the stream moved past the read's change number differs because the read is
// old (a full read of a big board takes seconds, and an agent step moves rows meanwhile), which is no fault of the stream.
export function countDifferences(held, rows, newer = () => false) {
  const ids = new Set(rows.map(r => r.id));
  return rows.filter(r => !newer(r.id) && JSON.stringify(r) !== JSON.stringify(held.get(r.id))).length + [...held.keys()].filter(id => !ids.has(id) && !newer(id)).length;
}

// A list read in pages, every page at one change number: a board that moves between two pages would shift rows from one page to the
// next, and the read would hold a row twice or not at all. `page(offset)` gives { change, rows }. It reads again up to `tries` times
// and then gives the last read as it is, with `steady` false: a read that never held one change is torn (a row moved from one page to the
// next) and compared with the held board it shows differences that no stream fault made, so a caller that judges must not use it.
export async function readConsistent(page, size = 1000, tries = 5) {
  let rows, change, steady = false;
  for (let t = 0; t < tries; t++) {
    rows = []; change = null;
    steady = true;
    for (;;) {
      const a = await page(rows.length);
      if (change !== null && a.change !== change) steady = false;
      change = a.change; rows.push(...a.rows);
      if (a.rows.length < size) break;
    }
    if (steady) break;
  }
  return { rows, change, steady };
}

// `read()` gives { rows, change } from a fresh connection; `peek()` gives the board's change number alone.
export function createSampler({ read, peek, now = Date.now, sleep = timeSleep, pollMs = 100, settleMs = SETTLE_MS, settleStepMs = 1000 }) {
  const s = { held: new Map(), heldChange: 0, behindSince: null, last: null, movedAt: new Map(), filledAt: 0, movedClock: new Map(), filledFrom: 0 };
  // A torn read (a row slipped from one page to the next while the board moved) is never the held board: a row it lacks or holds twice is
  // no row the stream will send again, so every later sample would count it as a difference. The held board then stays as it was, and
  // `s.torn` makes the samples give no reading until a whole read comes.
  s.torn = false;
  s.fill = async () => {
    const from = now(); let got = await read();
    for (let t = 0; got.steady === false && t < 2; t++) got = await read();
    if (got.steady === false) { s.torn = true; return; }
    const { rows, change } = got; s.torn = false; s.held = new Map(rows.map(r => [r.id, r])); s.heldChange = change; s.filledAt = change; s.filledFrom = from; s.movedAt.clear(); s.movedClock.clear();
  };
  // One stream message, as a window applies it: `ticket` sets a row; `board` and `reset` read the list again.
  // Messages are applied in the order they came. While the list is read (or a read is wanted), later messages wait in `buffer`, and
  // the read that ends applies the ones newer than itself: a read that began before a message must not overwrite it. Any number of
  // `board` and `reset` messages that arrive meanwhile ask for one more read, never one read each, so a burst of changes keeps neither
  // a queue of full reads nor their memory, and the held board does not fall behind by the length of that queue.
  let buffer = [], wanted = false, running = null;
  const put = (id, event, data) => {
    if (event === 'ticket') { s.held.set(data.id, data); s.movedAt.set(data.id, Number(id) || 0); s.movedClock.set(data.id, now()); s.heldChange = Math.max(s.heldChange, Number(id) || 0); }
    else if (Number(id) > s.heldChange) s.heldChange = Number(id);
  };
  const settle = async () => {
    try {
      while (wanted) {
        wanted = false;
        await s.fill();
        // Newer numbers are kept. An equal number is a clock-moved row (it keeps its number), kept only when it arrived after this read began:
        // one that arrived before it is older than what the read holds, and applying it would put an old row over a newer one.
        buffer = buffer.filter(m => Number(m[0]) > s.heldChange || (Number(m[0]) === s.heldChange && m.at >= s.filledFrom));
      }
    } finally {
      const rest = buffer; buffer = []; running = null;
      for (const m of rest) put(...m);
    }
  };
  s.apply = (id, event, data) => {
    if (event === 'board' || event === 'reset') { wanted = true; running ??= settle(); }
    else if (running) { const m = [id, event, data]; m.at = now(); buffer.push(m); }
    else put(id, event, data);
    return running ?? Promise.resolve();
  };
  // The stream came back after it dropped: what changed while it was away never arrives, so the board is read again.
  s.reconnected = () => s.apply('0', 'reset', {});
  // A sample, or null when the board did not change since the last one. While the held board is behind it waits up to BEHIND_MS for the
  // stream to arrive; a row that still differs, or a board behind for longer, is a bad reading.
  // A row is newer than the read when it came after the read's change number, or (a row a clock moved keeps the change number it had)
  // when it came after the read began.
  // A row that is not the same in this read as in the read before it, in the same sample, is still moving (a clock text, and each read
  // of a big board moves more of them): it is the engine's catch-up that sends it, and the next read of it differs again. Only a row that
  // stands still across two reads and still differs from the held board is a bad reading.
  const isNewer = full => id => s.filledAt > full.change || s.filledFrom > full.at || (s.movedAt.get(id) ?? 0) > full.change || (s.movedClock.get(id) ?? -Infinity) > full.at || full.moving?.has(id);
  const diff = full => countDifferences(s.held, full.rows, isNewer(full));
  s.sample = async () => {
    const board = await peek();
    await (running ?? Promise.resolve()).catch(() => {});
    if (s.torn) { await s.fill(); if (s.torn) return null; s.last = null; } // no whole held board yet: read again, and no reading until there is one
    if (board === s.last) return null;
    s.readJson = null; // the first read of a sample is compared with nothing: a row that moved since the last sample is no excuse
    // The full read can take longer than BEHIND_MS on a big board, and the board moves meanwhile. So the wait for the stream starts when
    // the read ends, and rows are compared only when the held board stands at the change number of the read; a board that moved on
    // during the read is read again.
    const once = async () => {
      let full, since = null;
      for (let t = 0; t < 5; t++) {
        const at = now();
        full = { ...(await read()), at };
        if (full.steady === false) continue; // a torn read: read again
        const json = new Map(full.rows.map(r => [r.id, JSON.stringify(r)]));
        if (s.readJson) full.moving = new Set([...json].filter(([id, j]) => s.readJson.get(id) !== j).map(([id]) => id));
        s.readJson = json;
        since = now();
        while (s.heldChange < full.change && now() - since <= BEHIND_MS && diff(full) > 0) { await sleep(pollMs); await (running ?? Promise.resolve()).catch(() => {}); }
        if (s.heldChange <= full.change || diff(full) === 0) break;
      }
      return { full, since, d: full.steady === false ? 0 : diff(full) };
    };
    let { full, since, d } = await once();
    if (full.steady === false) return null; // every read was torn by the moving board: no reading this time, the next sample tries again
    // A row that differs while the held board stands at the read's change moved by a clock: the stream sends it at its next catch-up, so
    // the board is read again until the rows agree, for at most `settleMs`. A row still different after that is a bad reading.
    for (let waited = 0; d > 0 && s.heldChange >= full.change && waited < settleMs; waited += settleStepMs) {
      await sleep(settleStepMs); await (running ?? Promise.resolve()).catch(() => {});
      ({ full, since, d } = await once());
    }
    s.behindSince = d > 0 && s.heldChange < full.change ? since : null; // equal rows are current, whatever the change number
    const r = judge({ differences: d, heldChange: s.heldChange, boardChange: full.change, behindSince: s.behindSince, now: now(), info: d > 0 ? describeDifferences(s.held, full.rows, isNewer(full)) : null });
    if (d > 0) r.list = listDifferences(s.held, full.rows, isNewer(full));
    s.last = full.change;
    // A first difference that stands while the held board is at the read's change number is healed, as a window heals itself: the held board is read again and the reading is kept as good,
    // with its rows named. Killing the front process on one such difference is what kept the alarm coming back, each patch excusing one
    // more kind of row. A real stream fault differs again in the next sample, with no clean one between, and that is the bad reading.
    if (d === 0) s.healed = false;
    else if (!s.healed && s.heldChange >= full.change) {
      s.healed = true;
      await s.fill();
      return { ...r, ok: true, healed: true, detail: `healed: ${r.detail}` };
    }
    return r;
  };
  return s;
}

// The text of a stream, in chunks, as messages. Every message of a chunk goes to `apply` at once and in order, never one after another
// behind an await, so a chunk that arrives meanwhile cannot put its messages before them. Gives a promise for all of them.
export function streamParser(apply) {
  let buf = '';
  return chunk => {
    buf += chunk;
    const parts = buf.split('\n\n'); buf = parts.pop();
    const done = [];
    for (const p of parts) {
      const event = /^event: (.+)$/m.exec(p)?.[1], data = /^data: (.+)$/m.exec(p)?.[1], id = /^id: (.+)$/m.exec(p)?.[1];
      if (event && data) try { done.push(Promise.resolve(apply(id, event, JSON.parse(data))).catch(() => {})); } catch { /* a message that is no JSON */ }
    }
    return Promise.all(done);
  };
}
