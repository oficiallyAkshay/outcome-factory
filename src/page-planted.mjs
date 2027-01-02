// The planted press: each hour the engine presses Open page on a real card of its own planted test question, in a headless browser, by turns
// on the Needs page, in the graph and on the answer sheet; once a day it stops the page server first. One at a time. It touches only the
// planted ticket, never a real question (docs/reference/questions.md).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAY } from './time.mjs';
import { keepPage } from './pages.mjs';
import { ask } from './questions.mjs';
import { PLACES, PLACE_HINT, pressesOf } from './page-press.mjs';
import { withStream, streamOf } from './lanes.mjs';

// The schedule: one planted press each hour, the first 5 minutes after the engine starts; a press that runs longer than PRESS_LIMIT_MS is cut.
export const PRESS_EVERY_HOURS = 1, PLANTED_FIRST_MS = 5 * 60_000, PRESS_LIMIT_MS = 90_000;
export const plantedTask = run => ({ hours: () => PRESS_EVERY_HOURS, first: PLANTED_FIRST_MS, run });

export const PLANTED_TICKET = 'press-test';
const HTML = '<!doctype html><title>Press test page</title><p>The page the engine presses Open page on, to check that it opens.</p>';

// Writes the held planted ticket under the source the tracker check accepts. The source is the ticket's own, else the tracker the
// database names; a refusal that names another tracker (a handle that does not know it) is answered once with the name it gives.
function holdPlanted(db, cur, stream = null) {
  const write = source => db.upsertTicket({ id: PLANTED_TICKET, source, title: 'Open page press test (planted)', job: 'build', intent: 'held', ...(stream ? { labels: withStream(cur?.labels, stream) } : {}) });
  const first = cur?.source || db.tracker?.() || db.meta?.('tracker') || 'engine';
  try { return write(first); } catch (e) {
    const named = e?.code === 'not_in_tracker' ? /connected tracker \(([^)]+)\)/.exec(String(e.message))?.[1] : null;
    if (!named || named === first) throw e;
    return write(named);
  }
}

// The planted ticket and its one open question with a kept page; made once, found again after. Returns { ticket, round }.
// The work stream the live app draws the card in: the graph and Needs open scoped to a stream, and a ticket in none is drawn nowhere.
// The first stream of the layout that is not the catch-all; null when the board has none (then the card is drawn unscoped).
export const plantedStream = (lanes = []) => lanes.find(l => !l.catchAll)?.id ?? null;

export function ensurePlanted(db, { now = Date.now, stream = null } = {}) {
  // Written again whenever it is not held: a tracker pull that closed or dropped the planted ticket is put back, held and of the connected tracker.
  const cur = db.ticket(PLANTED_TICKET);
  if (!cur || cur.intent !== 'held' || (stream && streamOf(cur) !== stream)) holdPlanted(db, cur, stream);
  const open = db.openQuestion(PLANTED_TICKET);
  if (open?.body?.page?.id) return { ticket: PLANTED_TICKET, round: open.round };
  const dir = mkdtempSync(join(tmpdir(), 'of-press-'));
  try {
    mkdirSync(join(dir, 'site'));
    writeFileSync(join(dir, 'site', 'index.html'), HTML);
    const { page } = keepPage(db, dir, { path: 'site/index.html', title: 'Press test page' });
    const choices = [{ label: 'Looks right', description: 'Nothing changes; this is the engine\'s own test question.' }, { label: 'Looks wrong', description: 'Nothing changes; this is the engine\'s own test question.' }];
    const round = ask(db, PLANTED_TICKET, { text: 'Does the test page open? This question checks Open page.', choices, suggestion: choices[0].label, evidence: ['planted by the engine every hour to check Open page'], page, need: { kind: 'parked', tickets: [PLANTED_TICKET] } });
    return { ticket: PLANTED_TICKET, round };
  } finally { rmSync(dir, { recursive: true, force: true }); void now; }
}

// The place of the next planted press: the one whose last planted press is oldest, so the three go by turns.
export function nextPlace(db) {
  const last = p => pressesOf(db).filter(x => x.planted && x.place === p).at(-1)?.started ?? 0;
  return [...PLACES].sort((a, b) => last(a) - last(b))[0];
}
// One press a day is made with the page server stopped first.
export const stopFirst = (db, now = Date.now()) => !pressesOf(db).some(p => p.planted && p.stoppedServer && now - p.started < DAY);

// A fault of the test itself (no kept page, no ticket to hold it): kept apart from the presses, so it is no press on a real kept page and
// never resets the count. GET /api/presses lists them as testFaults.
export const FAULT = 'press-fault:';
function recordTestFault(db, { place, e, t }) {
  const n = (Number(db.kvKeys(FAULT).at(-1)?.slice(FAULT.length)) || 0) + 1;
  db.kvJson(`${FAULT}${String(n).padStart(9, '0')}`, { n, place, at: t, fault: String(e?.message ?? e).slice(0, 200) });
}

let busy = false;
const within = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(what)), ms); })]).finally(() => clearTimeout(t)); };
// A failed record for a press that could not be driven, so it shows and resets the count instead of leaving nothing.
function recordFailed(db, { ticket, round, place, stopped, e, t }) {
  const n = (Number(db.kvKeys('press:').at(-1)?.slice(6)) || 0) + 1;
  db.kvJson(`press:${String(n).padStart(9, '0')}`, { n, ticket, round, place, planted: true, started: t, ended: t, ms: 0, stoppedServer: stopped, result: 'failed', answer: null, drive: String(e?.message ?? e).slice(0, 200) });
}
// Runs one planted press. `drive({ place, ticket, round })` clicks Open page on the planted card in a headless browser and waits for the
// press to end; `stopServer` stops the page server before it. A press that cannot be driven, or that hangs past `limitMs`, is recorded as a
// failed press, so it shows and the next hour runs again.
export async function plantedPress(db, { drive, stopServer = null, pressStopped = null, now = Date.now, limitMs = PRESS_LIMIT_MS, stream = null } = {}) {
  if (busy) return null; // one at a time
  busy = true;
  let place = nextPlace(db), stopped = false, ticket = PLANTED_TICKET, round = 0;
  try {
    const before = pressesOf(db).length;
    try {
      try { ({ ticket, round } = ensurePlanted(db, { now, stream })); } catch (e) { recordTestFault(db, { place, e, t: now() }); return { place, stopped: false, presses: 0, testFault: true }; }
      stopped = !!stopServer && stopFirst(db, now());
      db.kv(PLACE_HINT, place);
      // The app and the page are served by one process, so a press from the app cannot reach the engine while it is stopped: the stopped
      // press is made on the engine's own press code (the same start and end records), then a real tab opens the page.
      const ended = () => { const all = pressesOf(db); return all.length > before && !!all.at(-1).ended; };
      await within((async () => {
        if (stopped) await stopServer();
        if (stopped && pressStopped) await pressStopped({ place, ticket, round, stoppedFirst: true });
        else await drive({ place, ticket, round, ended });
      })(), limitMs, `the press did not end within ${Math.round(limitMs / 1000)} s`);
    } catch (e) {
      // A press that started and never ended is closed by the engine's own sweep; one that never started gets its failed record here.
      const all = pressesOf(db);
      if (all.length > before && !all.at(-1).ended) { const p = all.at(-1); p.ended = now(); p.ms = p.ended - p.started; p.result = 'failed'; p.drive = String(e?.message ?? e).slice(0, 200); db.kvJson(`press:${String(p.n).padStart(9, '0')}`, p); }
      else if (all.length === before) recordFailed(db, { ticket, round, place, stopped, e, t: now() });
    }
    return { place, stopped, presses: pressesOf(db).length - before };
  } finally { busy = false; }
}
