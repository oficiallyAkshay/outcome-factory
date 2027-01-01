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

export const PLANTED_TICKET = 'press-test';
const HTML = '<!doctype html><title>Press test page</title><p>The page the engine presses Open page on, to check that it opens.</p>';

// The planted ticket and its one open question with a kept page; made once, found again after. Returns { ticket, round }.
export function ensurePlanted(db, { now = Date.now } = {}) {
  const open = db.openQuestion(PLANTED_TICKET);
  if (open?.body?.page?.id) return { ticket: PLANTED_TICKET, round: open.round };
  if (!db.ticket(PLANTED_TICKET)) db.upsertTicket({ id: PLANTED_TICKET, source: 'engine', title: 'Open page press test (planted)', job: 'build', intent: 'held' });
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

let busy = false;
// Runs one planted press. `drive({ place, ticket, round })` clicks Open page on the planted card in a headless browser and waits for the
// press to end; `stopServer` stops the page server before it. A press that cannot be driven is recorded as a failed press, so it shows.
export async function plantedPress(db, { drive, stopServer = null, pressStopped = null, now = Date.now } = {}) {
  if (busy) return null; // one at a time
  busy = true;
  try {
    const { ticket, round } = ensurePlanted(db, { now });
    const place = nextPlace(db), stopped = !!stopServer && stopFirst(db, now());
    const before = pressesOf(db).length;
    db.kv(PLACE_HINT, place);
    // The app and the page are served by one process, so a press from the app cannot reach the engine while it is stopped: the stopped
    // press is made on the engine's own press code (the same start and end records), then a real tab opens the page.
    const ended = () => { const all = pressesOf(db); return all.length > before && !!all.at(-1).ended; };
    try {
      if (stopped) await stopServer();
      if (stopped && pressStopped) await pressStopped({ place, ticket, round, stoppedFirst: true });
      else await drive({ place, ticket, round, ended });
    } catch (e) {
      const n = (Number(db.kvKeys('press:').at(-1)?.slice(6)) || 0) + 1, t = now();
      db.kvJson(`press:${String(n).padStart(9, '0')}`, { n, ticket, round, place, planted: true, started: t, ended: t, ms: 0, stoppedServer: stopped, result: 'failed', answer: null, drive: String(e?.message ?? e).slice(0, 200) });
    }
    return { place, stopped, presses: pressesOf(db).length - before };
  } finally { busy = false; }
}
