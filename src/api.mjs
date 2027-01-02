// The API: reads the work database, takes events, and serves the app's page, so the app needs no server of its own.
import { sized } from './attachment-sizes.mjs';
import { farKey, cellsKey, countOf, limitedKeys } from '../adapters/hosts.mjs';
import { pressStart, pressEnd, PressError, isPlanted, PLANTED_OPEN, chatOpens } from './chat-presses.mjs';
import { startPress, endPress, pressesOf, pressReport, closeLostPresses, PLACE_HINT } from './page-press.mjs';
import { PLANTED_TICKET } from './page-planted.mjs';
import { plantedQuestions, plantedProofs } from './chat-planted.mjs';
import { PLANTED_FLAG } from './chat-markers.mjs';
import { pageOf, pageUrl, pageName, pageIdOf, namePages, rangeOf, typeOfPage } from './pages.mjs';
import * as phone from './phone.mjs';
import * as push from './push.mjs';
import { ownerAlarms } from './owner-alerts.mjs';
import { todoOf } from './alarm-classes.mjs';
import { createServer } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { writeLimiter } from './pr-limit.mjs';
import { fileToken } from './claim.mjs';
import { jobToken } from '../adapters/agent/write-turn.mjs';
import { join, relative, isAbsolute, sep, dirname, resolve } from 'node:path';
import { PLACE_ENTRIES, explainer, board, usage, workingRuns, checkingRuns, outcomeKey, holdersOf, startOrder } from './router.mjs';
import { whyView, checkUnexplained } from './slot-reasons.mjs';
import { cellView, remoteHold, seats, limitOf, cells, burstCells } from './place.mjs';
import { LIMIT, stopBurst, startBurst, openBurst } from './burst.mjs';
import { crossingOf } from './ring.mjs';
import { setBlockers } from './old-links.mjs';
import { layoutOf, listed, ranked, modeOf, nameOf, MODES } from './lanes.mjs';
import { layoutSaver } from './layout.mjs';
import { limitSaver } from './limit-save.mjs';
import { answerSaver } from './answer-save.mjs';
import { retryRefused } from './refused-call.mjs';
import { createHooks, trackerHealth, readRaw, readBytes } from './intake.mjs';
import { attach as attachFile, MAX_BYTES as ATTACH_BYTES } from './attachments.mjs';
import { plan as planOutcome, intake } from './planner.mjs';
import { planGoal, fileGoal, REVIEW_JOB } from './outcomes.mjs';
import { totals } from './totals.mjs';
import { storedPullCounts } from './pull-counts.mjs';
import { homeRead } from './home-read.mjs';
import { plan as throughputPlan, pace as throughputPace, filedWhileJudging, finishedOutcomes, expectedExtra, ratesOf, unitsAhead, creditAhead, FIXED, UNITS_PER_HOUR } from './throughput.mjs';
import { integrations, roles, choose } from './integrations.mjs';
import { httpError } from './http-error.mjs';
import { record as recordWindowTimes, load as loadWindowTimes, KINDS as WINDOW_KINDS, fallbackRoute, answeredBy, FALLBACK_JOBS } from './window-times.mjs';
import { VERSION, notesSince } from './update.mjs';
import { settings, saveSettings, saveLanes, saveLaneOrder, setLaneMode, setLaneSlots, setLaneName, setModelChoices, modelsOf, saveStates } from './config.mjs';
import { assertValid } from './schema.mjs';
import { bodySpec, bodyFaults } from './request-bodies.mjs';
import { reopenForPicks } from './picks.mjs';
import { listOff, startNotNow } from './not-now.mjs';
import { isOff, askedOf, startSetup, recordsOf as npmRecords, advanceSteps, answered as npmAnswered, SET_UP } from './npm-setup.mjs';
import { runSetup, stopSetup, isActive, unfinished, sweepTemp } from './npm-run.mjs';
import { press as pressRun, view as runView, stop as stopCommandRun, recover as recoverRuns, tickWaiting, PressError as RunPressError } from './command-run.mjs';
import { passPublished } from './npm-publish.mjs';
import { RECHECK_MS as NPM_RECHECK_MS } from './npm-setup.mjs';
import { rewriteQuestion, settleUnneeded, ask as askQuestion, post as postQuestion } from './questions.mjs';
import { keepSpot } from './spot.mjs';
import { tracked, doneWhenDetail, CANCEL_CAUSES, OPEN_RUN, CLOSED_STAGE } from './stage.mjs';
import { coverFaults, writeProofs, writeReasons } from './proof-write.mjs';
import { typedView, withEngine, fixesDone, ENGINE_MACHINE } from './proof-typed.mjs';
import { isOutcome, awaitsVersion } from './board-facts.mjs';
import { goalDate } from './proof-panel.mjs';
import { DAY, clock, sleep } from './time.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { proveLines, stateOf } from './proof-watch.mjs';
import { isDocument, DOCUMENT_TYPE, withReplaced, documentsOf, textOf } from './documents.mjs';
import { markRead, lastReadBefore, changesBetween, changedParts } from './file-changes.mjs';
import { MODEL_MS } from './policy.mjs';
import { createMeters } from './meters.mjs';
import { readImpact, liveReaders } from './impact.mjs';
import { boardFacts, markPrivate, PREVIEW } from './report.mjs';
import { chat } from './chat.mjs';
import { readChat, sendChat, chatErrorLine } from './question-chat.mjs';
import { kinds, kindOf, publicContract, routeOf } from './chat-kinds.mjs';
import { readMessages, prepareChat } from './chat-service.mjs';
import { lineRow, saving } from './db.mjs';
import { lineTree } from './after.mjs';
import { lineHeldText } from './legacy-hold.mjs';
import { nextCheckOf, listReads, proofWaits } from './proof-schedule.mjs';
import { lockOn, ticketsUnder } from './proof-look.mjs';
import { removeLineProof } from './proof-remove.mjs';
import { trialProof } from './proof-trial.mjs';
import { isLock } from './trial.mjs';
import { picksOf, pickKey } from './proof-pick.mjs';
import { checkPlan, checkNow, readPress, codeRead } from './proof-read.mjs';
import { syncCheckouts } from './repo-sync.mjs';
import { openPress, answered, frontSent, lostPress, markQueued, endPress as endCheckPress } from './check-presses.mjs';
import { checkFiling, watchingText, WATCHING } from './filing-check.mjs';
import { setCounts, putSlots, rowsOf, inForce, usedCounts } from './slot-counts.mjs';
import { buildRefusal } from './build-findings.mjs';
import { beginPause, endPause, pauses } from './pause-record.mjs';
import { callerOf, noteRunnerChange, runnerChanges, SESSION_REFUSAL } from './caller.mjs';
import { fileFiling, planTeam, streamTeam } from './filing-door.mjs';
import { servedPage } from './page-source.mjs';
import { createPreviews } from './preview.mjs';
import { heldRows } from './held-rows.mjs';
import { lineKeep } from './line-keep.mjs';
import { holdsOf } from './holds.mjs';
import { hereLines, HERE_QUEUE } from './here-wait.mjs';
import { nextReview, lineNextLooks } from './gap-lines.mjs';
import { waitingView } from './waiting.mjs';
import { LOOPBACK_HOST, PROXY_HEADER } from './front.mjs';
import { once } from './idempotency.mjs';
import { writeStatus } from './status-write.mjs';
import { readFacts, writeFacts } from './engine-facts.mjs';

// The API answers only a request whose Host names this machine (a DNS-rebound name is refused), and only a page
// served by the engine itself, or listed in "cors", may call it from a browser.
const PAGE_HOST = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.page\.localhost(?::\d+)?$/;
const OLD_PAGE_HOST = /^([0-9a-f]{64})\.page\.localhost(?::\d+)?$/; // the address before names: still answered, never given out
// A lesson's level is where it came from: runbook (a file), you (the owner: the planner, or no source) or review (runs).
const levelOf = runs => runs.some(r => r.startsWith('file:')) ? 'runbook' : !runs.length || runs.includes('planner') ? 'you' : 'review';
const lessonView = ({ runs, scope, ...l }) => { const [kind, name] = scope.split(/:(.*)/); return { ...l, scope: kind, ...(name ? { [kind]: name } : {}), sources: runs, level: levelOf(runs) }; };

const UI_TICKET_FIELDS = ['id', 'title', 'body', 'repo', 'job', 'parent', 'blockers', 'rank', 'kind', 'intent', 'line'];
// Raise it, with info.version in docs/openapi.json, when a route is added or changes: a page names the lowest API it needs.
const API_VERSION = '0.27.0';

// What changed in a versioned document since the version the owner read: `since` is { whole: 'first' | 'most' } for the whole file, or
// { from, changes, removed } against the last read version older than this one (src/file-changes.mjs).
function sinceRead(db, ticket, a) {
  if (!a?.version || a.notes || !a.hash) return a;
  const read = lastReadBefore(db, ticket, a), was = read && db.blob(read.hash), now = db.blob(a.hash);
  if (!now) return a;
  const r = changesBetween(was ? textOf(db, read) : null, textOf(db, a));
  return { ...a, since: r.whole ? { whole: r.whole } : { from: read.version, changes: changedParts(r), removed: r.removed } };
}

// A question's body as every read gives it: the replaced attachments marked, and the page's address (never stored: it names this
// engine's port). The one place both reads (a ticket's entries and the question list) dress a question.
// `preview`: the state of the running preview of the question's commit, on a ticket's read only (the question list is kept by the front
// process until the board changes, and a preview moves without a change).
function dressQuestion(db, ticket, b, port, preview = null) {
  const o = b.attachments ? { ...b, attachments: withReplaced(db, ticket, b.attachments).map(a => sinceRead(db, ticket, sized(db, a))) } : b;
  const p = o.preview && preview ? { ...o, preview: { ...o.preview, ...preview, ...(preview.output && { output: preview.output.join('\n') }) } } : o;
  return p.page?.id ? { ...p, page: { ...p.page, url: pageUrl(p.page, port, pageName(db, ticket, p.page)) } } : p;
}

function page(url, max) {
  const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : max;
  const offset = Number(url.searchParams.get('offset') ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw httpError(400, 'limit must be 1 to 1000');
  if (!Number.isInteger(offset) || offset < 0) throw httpError(400, 'offset must be 0 or more');
  return { limit, offset };
}

// A step's label: the plain present-tense line its runbook gives it, or null. It is read from the runbook the run started with,
// so a runbook edit never relabels a run; a nested step ("<sid>>review/apply") is found in that runbook's children.
function labeler(db) {
  const cache = new Map();
  const defsOf = run => {
    if (cache.has(run)) return cache.get(run);
    const m = new Map();
    const rb = db.runbookOf(run);
    for (const book of rb ? [rb, ...Object.values(rb.children ?? {})] : [])
      for (const s of book.steps ?? []) if (!m.has(`${book.id}/${s.id}`)) m.set(`${book.id}/${s.id}`, s);
    if (cache.size > 2000) cache.clear();
    cache.set(run, m);
    return m;
  };
  const def = (run, id) => defsOf(run).get(String(id).split('>').at(-1)) ?? null;
  const label = (run, id) => (typeof def(run, id)?.label === 'string' ? def(run, id).label : null);
  label.def = def;
  return label;
}

// Who holds a step now: 'owner' (it waits on an open question), 'github' (a wait or code step on GitHub), 'spillproof' (the agent's newest
// call is a push, which the leak screen reads), 'poolshark' (a job runner starts the step through Pool Shark and no session has begun), 'agent' (with the run's own preset), else 'engine'. Only a ticket's build is held by an agent or GitHub: every step of another job is 'engine'.
const PUSHING = /\bgit push\b|\bpush(?:ing|es)?\b/i;
function holderOf(db, label, r) {
  const d = label.def?.(r.run, r.step), kind = d?.kind, key = String(d?.until ?? d?.run ?? '');
  if (r.state === 'waiting' && (db.openQuestion(r.ticket) || db.waitingStep(r.run)?.output?.unapproved)) return { holder: 'owner' };
  if (r.job && r.job !== 'build') return { holder: 'engine' }; // the engine's own jobs (review, proof check, report, filing) are Outcome Factory's, also their agent steps
  if ((kind === 'wait' || kind === 'code') && key.startsWith('github.')) return { holder: 'github' };
  if (kind !== 'agent') return { holder: 'engine' };
  if (r.state === 'running' && r.act && r.act_at >= r.at && PUSHING.test(r.act)) return { holder: 'spillproof' };
  if (r.state === 'running' && r.pool) return { holder: 'poolshark', ...(r.agent ? { agent: r.agent } : {}) };
  return { holder: 'agent', ...(r.agent ? { agent: r.agent } : {}) };
}

function nowOf(db, label) {
  const out = new Map();
  for (const r of db.activeSteps())
    out.set(r.ticket, { run: r.run, step: r.step, label: label(r.run, r.step), state: r.state, at: r.at, ...holderOf(db, label, r), ...(r.act && r.state === 'running' && r.act_at >= r.at ? { act: r.act } : {}) });
  return out;
}

// The stream: each committed change the bus publishes (from this process or another, through the wake file) is read after the last change
// number read and pushed oldest first. A message's id: is its row's change number, so a client that reconnects with Last-Event-ID (or
// ?since=) gets what it missed. A `board` signal follows a change that moves other tickets' explain, lane or order. A reconnect further
// behind than maxReplay gets a `reset`, so one client cannot make the engine read the whole database.
// With the `changes` memory change on (`changes.on()`, src/held-rows.mjs), the `board` signal after a change is replaced by a `ticket`
// message for each row of the full list that moved (`changes.rows()`), and the catch-up read sends the rows a clock time moved. A
// reconnect that missed a change or a clock time, the first one after a restart, and the moment the change turns on, get a `reset`: the
// moved rows of a gap are not kept.
export function createWatcher(db, { view = rows => rows, label = () => null, maxReplay = 5000, log = () => {}, changes = null, catchupMs = 10_000, checkMs = 0, answer = null, gapMs = 2000, lockTries = 5, lockWaitMs = 40, again = null } = {}) {
  const src = (table, shape, batch = null) => ({ table, shape, batch });
  const sources = {
    ticket: src('tickets', r => ({ ...r, blockers: JSON.parse(r.blockers) }), view),
    run: src('runs'),
    step: src('steps', r => ({ ...r, output: r.output ? JSON.parse(r.output) : null, label: label(r.run, r.id) })),
    entry: src('entries', r => ({ ...r, body: JSON.parse(r.body) })),
    // The stored sort key is sent as sort_key: `order` elsewhere is the position from 0 inside the lane.
    outcome: src('outcomes', ({ ord, ...r }) => ({ ...r, sort_key: ord })),
    line: src('lines', lineRow),
  };
  const BOARD = new Set(['ticket', 'run', 'outcome', 'line']);
  const moves = (k, d) => BOARD.has(k) || (k === 'entry' && (d.kind === 'question' || d.kind === 'answer' || d.kind === 'finding'));
  const clients = new Set();
  const frame = (id, event, data) => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const held = changes && heldRows(changes);
  const isOn = () => { try { return !!changes?.on(); } catch { return false; } };
  // A row can move with no new change number (a clock time that fell due), and a restart may bring other settings with none. So the number
  // a client comes back with does not say it holds those rows: up to `unsure`, it reads the whole list again.
  let sentAt = 0, unsure = 0, checkedAt = -Infinity, list = null;
  const numberNow = change => Math.max(change, Number(db.meta('change') ?? 0));
  const hold = change => { held.reset(); list = null; sentAt = unsure = numberNow(change); };
  // The number is read first: a read that fails after moved() would lose rows it already counts as sent.
  const movedText = change => { const n = numberNow(change), m = held.moved(); list = m.all; if (n <= sentAt && (m.rows.length || m.gone)) unsure = n; sentAt = n; return m.rows.map(t => frame(change, 'ticket', t)).join('') + (m.gone ? frame(change, 'board', { change }) : '') + (m.rows.length || m.gone ? tpFrame(change) : ''); };
  function replay(kinds, from, to = {}, on = false, live = false) {
    const out = [];
    for (const k of kinds) {
      if (on && k === 'ticket') continue; // the moved rows carry each changed ticket, as the full list gives it
      const rows = db.changesAfter(sources[k].table, from[k] ?? 0).filter(r => r.change <= (to[k] ?? Infinity));
      const shaped = sources[k].shape ? rows.map(sources[k].shape) : rows;
      const views = sources[k].batch ? sources[k].batch(shaped) : shaped;
      rows.forEach((r, i) => out.push([r.change, k, views[i]]));
    }
    out.sort((x, y) => x[0] - y[0]);
    const text = out.map(([c, k, d]) => frame(c, k, d));
    if (!on && out.some(([, k, d]) => moves(k, d))) text.push(frame(out.at(-1)[0], 'board', { change: out.at(-1)[0] }));
    if (out.some(([, k, d]) => moves(k, d))) text.push(live ? tpFrame(out.at(-1)[0]) : frame(out.at(-1)[0], 'throughput', { change: out.at(-1)[0] })); // the throughput read moves with the board
    return text;
  }
  // The throughput message goes out only when the answer differs from the last one sent, at most once in `gapMs` (the first one a gap after the first window opens), and carries only the
  // figures that changed (with their values). The time `at` is no figure: times go as start times the page counts up itself. With no window
  // open nothing is sent or worked out. Without an `answer` the message goes out at once, as before.
  let tpShut = false, tpTimer = null, tpBusy = false, tpAgain = false, tpAt = -Infinity, tpChange = 0, tpLast = null;
  const tpFrame = change => {
    if (!answer) return frame(change, 'throughput', { change });
    tpChange = Math.max(tpChange, change);
    if (!clients.size || tpShut) return '';
    if (tpBusy) { tpAgain = true; return ''; }
    if (!tpTimer) { tpTimer = setTimeout(tpSend, Math.max(0, tpAt + gapMs - Date.now())); tpTimer.unref?.(); }
    return '';
  };
  async function tpSend() {
    tpTimer = null;
    if (!clients.size) return;
    tpBusy = true; tpAt = Date.now();
    try {
      await new Promise(r => setImmediate(r)); // a read that waits goes first, before the answer is worked out
      const { at, ...cur } = await answer(), figures = {};
      const same = v => JSON.stringify(v, (k, x) => (k === 'minutes' ? undefined : x)); // a passing minute is no change: the page counts up from `started`
      for (const k of Object.keys(cur)) if (!tpLast || same(cur[k]) !== same(tpLast[k])) figures[k] = cur[k];
      tpLast = cur;
      if (Object.keys(figures).length) { const t = frame(tpChange, 'throughput', { change: tpChange, figures }); for (const c of clients) send(c, t); }
    } catch (e) { log(`throughput read failed: ${e?.message ?? e}`); tpLast = null; }
    finally {
      tpBusy = false;
      const wait = again?.(); // the forecast was kept: look once more when it may be worked out again
      if (tpAgain || wait) { tpAgain = false; if (wait && !tpTimer && clients.size && !tpShut) { tpTimer = setTimeout(tpSend, Math.max(wait, tpAt + gapMs - Date.now())); tpTimer.unref?.(); } else tpFrame(tpChange); }
    }
  }
  let mark = {};
  const top = () => Object.fromEntries(Object.entries(sources).map(([k, s]) => [k, db.topChange(s.table)]));
  const dirty = new Set();
  // A window that ended or closed takes no write; one that fails anyway is dropped, so a closed window never stops the engine.
  const send = (c, text) => {
    if (c.destroyed || c.writableEnded) return false;
    try { c.write(text); return true; } catch { clients.delete(c); return false; }
  };
  function read() {
    const kinds = [...dirty];
    const from = mark, now = top();
    // Only the kinds replayed move their marks, and only once the replay worked: a kind whose notification has not
    // arrived yet keeps its old mark, and a read that throws leaves its kinds dirty to be tried again.
    const on = isOn();
    if (held && !on) held.stop();
    const texts = replay(kinds, from, now, on, true);
    if (on && !held.holding) { const c = Math.max(0, ...Object.values(now)); hold(c); texts.push(frame(c, 'reset', { change: c })); }
    else if (on) { const t = movedText(Math.max(0, ...Object.values(now))); if (t) texts.push(t); }
    // The gate (the guard reason, the capacity wait, the heat cap) moves the reason of every waiting row and no row of a table. With the
    // changes mode off no row message carries it, so a `board` signal does: a window, and the reader's held board, read the list again.
    if (gated && !on && !texts.some(x => x.includes('event: board\n'))) { const c = Math.max(0, ...Object.values(now)); texts.push(frame(c, 'board', { change: c }), tpFrame(c)); }
    gated = false;
    for (const text of texts) for (const c of clients) send(c, text);
    mark = { ...mark, ...Object.fromEntries(kinds.map(k => [k, now[k]])) };
    for (const k of kinds) dirty.delete(k);
    if (on && list) check(Math.max(0, ...Object.values(now)));
  }
  // The live reading: the rows as sent against the list they were read from, after each change (`checkMs` can space them out; 0 by default,
  // so each change adds one reading), though it writes the whole list to JSON. A difference sends `board`, so no window keeps a wrong row, and switches the change off.
  function check(change) {
    const at = Date.now(), all = list;
    list = null; // the check holds no list between two reads
    if (at - checkedAt < checkMs) return;
    checkedAt = at;
    try {
      const d = held.differences(all), detail = `${d} difference(s) between the held board and a full read`;
      if (d) for (const c of clients) send(c, frame(change, 'board', { change }));
      changes.reading?.({ ok: d === 0, detail, each: true });
      if (d) changes.fault?.(new Error(detail));
    } catch (e) { log(`the check of the held rows failed: ${e?.message ?? e}`); if (isLock(e)) changes.skip?.(e); }
  }
  const busy = isLock;
  let catchup = null, scheduled = false, gated = false;
  // A read a held write answered with a lock is tried again a few times (bounded, LOCK_TRIES of LOCK_WAIT_MS) before it counts. One that still
  // meets the lock is a skipped reading, noted with its reason and time: never a fault of the change. The kinds stay dirty for the next read.
  const LOCK_TRIES = lockTries, LOCK_WAIT_MS = lockWaitMs;
  let lockTried = 0;
  const schedule = (delay = 0) => {
    if (scheduled) return;
    scheduled = true;
    const run = () => {
      scheduled = false;
      try { read(); lockTried = 0; }
      catch (e) {
        log(`stream read failed: ${e?.message ?? e}`);
        if (busy(e)) {
          if (++lockTried < LOCK_TRIES) { schedule(LOCK_WAIT_MS); return; }
          lockTried = 0;
          if (isOn()) changes.skip?.(e);
        } else if (isOn()) changes.fault?.(e);
      }
    };
    if (delay) { const t = setTimeout(run, delay); t.unref?.(); } else setImmediate(run);
  };
  const onChange = kind => {
    if (kind === 'gate') gated = true;
    for (const k of kind === undefined ? Object.keys(sources) : sources[kind] ? [kind] : []) dirty.add(k);
    schedule();
  };
  function signal(text) {
    if (!clients.size) return;
    try {
      if (dirty.size) read();
      const t = text(db.bumpChange());
      for (const c of clients) send(c, t);
    } catch { /* a busy database: the client's next poll or the next change covers it */ }
  }
  return {
    // State that is no row (pause, lane layout or mode, a config reload) changed: send `config` with a new number from the one
    // counter, then `board`, so a client reloads the views that depend on it. Rows already waiting go first, so the ids stay in order.
    // A read worked the whole list out again (a clock time fell due, a kept row aged): the rows it moved go to the windows now, not at the
    // next catch-up, so a full read made at once after it is no different from the rows the windows hold.
    built() { if (clients.size && held?.holding && isOn()) schedule(); },
    config() { signal(change => frame(change, 'config', { change }) + (held?.holding && isOn() ? movedText(change) : frame(change, 'board', { change })) + tpFrame(change)); },
    // A work stream's layout was written: send `layout` naming the stream, so a client reloads that stream's layout.
    layout(stream) { signal(change => frame(change, 'layout', { change, stream })); },
    add(res, from = null) {
      if (!clients.size) {
        tpAt = Date.now(); tpLast = null;
        mark = top(); db.on('change', onChange);
        catchup = setInterval(() => onChange(), catchupMs); catchup.unref();
        if (held) { held.stop(); if (isOn()) hold(Math.max(0, ...Object.values(mark))); }
      }
      const latest = Math.max(...Object.values(mark), Number(db.meta('change') ?? 0)); // a config frame's number is no row mark, but a client may hold it
      if (from !== null) {
        const kinds = Object.keys(sources);
        const behind = () => kinds.reduce((n, k) => n + db.countAfter(sources[k].table, from), 0);
        if (from > latest || behind() > maxReplay || (held?.holding && isOn() && (from < latest || from <= unsure))) send(res, frame(latest, 'reset', { change: latest }));
        else for (const text of replay(kinds, Object.fromEntries(kinds.map(k => [k, from])), mark)) send(res, text);
      }
      clients.add(res);
      const beat = setInterval(() => send(res, ': beat\n\n'), 15_000);
      res.on('close', () => {
        clearInterval(beat);
        clients.delete(res);
        if (!clients.size) { db.off('change', onChange); clearInterval(catchup); clearTimeout(tpTimer); tpTimer = null; }
      });
    },
    close() { tpShut = true; clearTimeout(tpTimer); tpTimer = null; for (const c of clients) c.end(); },
  };
}

function parseUrl(target) {
  try { return new URL(target, 'http://x'); } catch { throw httpError(400, 'bad request target'); }
}

// A save is confirmed inside this many milliseconds, whatever board work is still running behind it. The wait is short on purpose: the
// confirmation is the wait plus what the engine's one thread still owes (a pass, a write of a job) and the front process's hop, and the
// window counts a save over 1 s as a miss. At 800 ms a live save with a slow tracker answered in 810 to 860 ms on the live-size board
// with 8 jobs, and any stall of 150 ms in a pass pushed it over. A tracker that refuses inside this wait still answers 502.
export const SAVE_WAIT_MS = 150;
export const SAVE_SLOW_MS = 1000; // a save that takes longer, or is refused, is logged once with its route and reason
export const SAVE_LAND_MS = 700; // a save tries the write lock for this long in all, then it is refused with 503 so the window sends it again
export const SAVE_PAUSE_MS = 25;
// Runs a save again after a pause while the database says its write lock is held, until SAVE_LAND_MS have passed.
export async function landSave(fn, { landMs = SAVE_LAND_MS, pauseMs = SAVE_PAUSE_MS, now = Date.now } = {}) {
  const t0 = now();
  for (;;) {
    try { return await fn(); } catch (e) {
      if (!/database is locked|SQLITE_BUSY/i.test(`${e?.code ?? ''} ${e?.message ?? e}`)) throw e;
      if (now() - t0 + pauseMs >= landMs) throw httpError(503, 'the write lock stayed held: the old value is kept, send the save again', { code: 'save_refused' });
      await sleep(pauseMs);
    }
  }
}
// A request's own try for the write lock before it leaves the write to the next tick: one try with no wait, as SQLite's busy wait sleeps far
// past its timeout on some machines (50 ms took 300 ms on a Mac) and the engine's one thread sits in it.
export const SAVE_TRY_MS = 0;
const CI_FRESH_MS = 5000; // a held checks answer no older than this is sent as it is; an older one is sent marked ci_stale while GitHub is asked again
const CI_ASK_MS = 4000; // the longest the checks read waits for GitHub before it sends the last answer it has
export function createApi(db, { lanes = [], slots = 1, sideJobs = undefined, pools = [], laneOrder = [], configFile = null, settingsFile = null, web = null, token = process.env.OF_TOKEN, cors = [], proxy = {}, tailscaleRun = null, pageServer = null, pushFetch = undefined, hooks: hookOpts, repos = null, agent = null, log = console.error, jobs = [], outcomeJob = undefined, tools = integrations(), stream = {}, changes = null, light = null, limits = {}, chatContract = () => null, paused = () => false, onSettings = () => {}, updates = null, githubFor = null, npmSetup = null, commandRun = null, proofCtx = {}, pressLimit = undefined, tracker: trackerOpt = null, rules = {}, browserApps = [], designApps = () => null, meters = {}, guard = {}, impactReaders = null, windowTimes = null, readerState = () => null, reportCommands = {}, caller: callerRaw = callerOf, machine = createMeters({ config: meters, guard, base: configFile ? dirname(resolve(configFile)) : process.cwd() }) } = {}) {
  const fellBack = new Map(); // route -> reads of it the engine answered at 4 or more jobs
  // An engine passes the memory it holds (the pause, the layout, the agent, the updater, the meters); a process with only the database passes none.
  // Either way every answer below reads these facts from the record (src/engine-facts.mjs): the engine writes the record before it answers.
  const given = arguments[1] ?? {};
  // A reader thread of the front process has no engine memory and so no `configFile` (it would count as an engine); `settingsFile` names the settings file it writes a lane or settings save to.
  const saveFile = configFile ?? settingsFile;
  const live = ['lanes', 'slots', 'pools', 'laneOrder', 'paused', 'agent', 'updates', 'machine', 'meters', 'configFile'].some(k => Object.hasOwn(given, k));
  const facts = () => readFacts(db);
  const tracker = trackerOpt ?? hookOpts?.tracker ?? null; // the tracker that owns the tickets: it writes the blocks the graph asks for
  const filingDoor = { tracker, home: rules.filing?.alarms?.under ?? null }; // what a follow-up ticket is filed with (src/follow-up.mjs)
  const hooks = createHooks(db, hookOpts); // they carry their own signature, not the token
  push.keys(db); // the push keys are made here at first start, so no GET route ever writes
  const visibilities = new Map(); // a repository's visibility as GitHub gave it, kept an hour for the done reports (markPrivate)
  const ciKept = new Map(); // ticket -> the last good answer of its checks read
  const ciAsking = new Set(); // tickets whose checks are being asked of GitHub now
  const askCi = async (t, from, n) => {
    let timer;
    const p = await Promise.race([githubFor(t, from).view(n), new Promise((_, no) => { timer = setTimeout(() => no(new Error('GitHub was slow')), CI_ASK_MS); timer.unref?.(); })]).finally(() => clearTimeout(timer));
    const roll = p?.statusCheckRollup ?? [];
    // GitHub writes a time it does not have as null, an empty text or the zero time (year 1).
    const when = v => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) && new Date(t).getUTCFullYear() > 1 ? new Date(t).toISOString() : null; };
    const checks = roll.map(c => ({ name: c.name ?? c.context ?? 'check', status: String(c.status ?? (c.state ? 'COMPLETED' : '')).toLowerCase(), conclusion: String(c.conclusion ?? c.state ?? '').toLowerCase() || null, url: c.detailsUrl ?? c.targetUrl ?? null, started: when(c.startedAt), completed: when(c.completedAt) }));
    const failed = checks.some(c => ['failure', 'cancelled', 'timed_out', 'error', 'action_required'].includes(c.conclusion));
    const running = checks.some(c => c.status && c.status !== 'completed');
    const out = { pr: n, url: p?.url ?? null, state: p?.state ? String(p.state).toLowerCase() : null, merge: p?.mergeStateStatus ?? null, checks, ci: !checks.length ? 'none' : failed ? 'fail' : running ? 'pending' : 'pass', at: Date.now() };
    if (ciKept.size >= 200 && !ciKept.has(t.id)) ciKept.delete(ciKept.keys().next().value);
    ciKept.set(t.id, out);
    // The copy is kept in the database too, so a process that has only the database (the front's reader) answers the read from it.
    try { db.busyFor(SAVE_TRY_MS, () => db.meta(`ci:${t.id}`, JSON.stringify(out))); } catch (e) { if (!/locked|busy/i.test(e?.message ?? '')) throw e; }
  };
  const ciStored = id => { try { const v = JSON.parse(db.meta(`ci:${id}`) ?? 'null'); return v && typeof v === 'object' ? v : null; } catch { return null; } };
  const json = (res, code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  // The one error answer: { error: message, code, details? }. A 5xx is logged by the catch, and its text is never sent.
  const fail = (res, e, headers = {}) => json(res, e.status, { error: e.message, code: e.code, ...(e.details === undefined ? {} : { details: e.details }) }, headers);
  const statusesNow = async () => {
    if (!tracker?.statuses) throw httpError(501, 'this tracker has no statuses to map');
    try { return { tracker: tracker.name, ...await tracker.statuses() }; }
    catch (e) { throw httpError(502, `the tracker did not answer: ${String(e.message ?? e).slice(0, 160)}`); }
  };
  // A request's body is read once, so the router's check against the spec and the handler's own read see the same one.
  const bodies = new WeakMap(), noBody = new WeakSet();
  const body = req => {
    if (!bodies.has(req)) bodies.set(req, (async () => {
      const raw = await readRaw(req);
      if (!raw) { noBody.add(req); return {}; }
      let v;
      try { v = JSON.parse(raw); } catch { throw httpError(400, 'body is not JSON'); }
      if (v === null || typeof v !== 'object' || Array.isArray(v)) throw httpError(400, 'body must be a JSON object');
      return v;
    })());
    return bodies.get(req);
  };
  // A preview of a site at a question's commit (src/preview.mjs): its command comes from the repository settings only.
  const previews = createPreviews({ repos, ticketRepo: id => db.ticket(id)?.repo ?? null, answered: (t, r) => db.entries(t, 'answer').some(e => e.round === r), hot: async () => (await machine.read().catch(() => ({}))).thermal?.state === 'hot', log });
  // A request writes the facts only when they changed, and never waits on the write lock for it: when a job holds the lock the write is
  // skipped (the next request or tick writes it), so no save waits the full busy time before its own route runs.
  // The settings file is read again only when it changed: the reader answers GET /api/config from the record, so it holds the file's answers.
  let settingsAt = null, settingsMemo = null;
  // A file half written is no answer: the last good one stays (the reload keeps its old config the same way).
  const settingsKept = () => { try { const m = statSync(configFile).mtimeMs; if (m !== settingsAt || !settingsMemo) { settingsMemo = settings(configFile); settingsAt = m; } } catch { /* the last good answer stays */ } return settingsMemo; };
  const publish = part => {
    const was = facts().paused;
    let wrote = false;
    try { wrote = db.busyFor(SAVE_TRY_MS, () => writeFacts(db, part)); } catch (e) { if (!/locked|busy/i.test(e?.message ?? '')) throw e; }
    if (wrote && facts().paused !== was) watcher.config();
  };
  // The facts that change with no request: written at each request of an engine, after each of its ticks, and when the pause moves.
  const syncEngine = () => { if (live) publish({ ...(configFile && settingsKept() && { settings: settingsKept() }), paused: paused() || false, layout: L, order, github: !!githubFor, remote: agent?.remoteSlots ?? null, burst: agent?.burst ?? null, previews: previews.views() }); };
  // The layout stays the same object while its record is: what a reader keeps (the list, the plan) is kept for one layout object, so a new one
  // for each read had a process with only the database work the whole board out each time.
  let layoutText = null;
  const loadFacts = () => {
    if (live) return;
    const f = facts();
    if (!f.layout) return;
    const text = JSON.stringify([f.layout, f.order ?? []]);
    if (text !== layoutText) { layoutText = text; L = f.layout; order = f.order ?? []; }
  };
  const previewOf = params => {
    if (!db.ticket(params.ticket)) throw httpError(404, 'no ticket');
    const round = Number(params.round), q = db.entries(params.ticket, 'question').find(e => e.round === round)?.body;
    if (!q) throw httpError(404, 'no question in that round');
    return { round, commit: q.preview?.commit };
  };
  // The state of a running preview, or null. A read counts as use, so a preview whose question is on the screen does not stop.
  const previewNow = (ticket, round) => {
    if (live) { previews.keep(ticket, round); syncEngine(); }
    return facts().previews?.[`${ticket}:${round}`] ?? null;
  };
  const labelOf = labeler(db); // a step's runbook label
  const record = id => { const r = db.runRecord(id); return r && { ...r, steps: r.steps.map(x => ({ ...x, label: labelOf(x.run, x.id) })) }; };
  // `changes`: { on, fault, reading } of the `changes` memory change (bin/of.mjs passes its trial guard); off by default, as it ships.
  // What the figures take, for the replay measurement: the processor time (ms) and the count of the stream's throughput reads.
  const figuresCost = { ms: 0, reads: 0 };
  const figuresRead = async () => { const c0 = process.cpuUsage(); try { return await throughputNow({ fresh: false }); } finally { const c = process.cpuUsage(c0); figuresCost.ms += (c.user + c.system) / 1000; figuresCost.reads++; } };
  const watcher = createWatcher(db, { answer: () => figuresRead(), again: () => tpWait(), ...stream, log, label: labelOf, view: rows => placed(rows.map(t => db.ticket(t.id) ?? t)), changes: changes && { ...changes, rows: () => placedAll() }, checkMs: 30_000 });
  let root = null; // the real page folder, chosen on each page load: a new version installed meanwhile never mixes into one load
  const layout = (lanes, slots, pools, side, order) => ({ ...layoutOf(lanes, slots, pools, order), ...(side && { side }) });
  let L = layout(lanes, slots, pools, sideJobs, laneOrder);
  // The free places a reason line counts with (src/place.mjs seats): a ticket passed over for a place says so, not "starts next".
  const seat = () => seats(db, { remote: facts().remote ?? null, total: L.total });
  // A write to the live limits from a build session is refused, and the refusal is kept beside the changes (src/caller.mjs).
  // The process at the other end of a connection never changes, so the look for it (lsof, 5 s at worst, one run for each request before)
  // is made once for each connection, and started when the connection opens, before its first save arrives. A request that names its run
  // in a header is read as it is.
  const peers = new WeakMap();
  const caller = req => {
    const s = req.socket;
    if (!s || req.headers?.['x-of-run']) return callerRaw(req);
    if (!peers.has(s)) peers.set(s, callerRaw({ headers: {}, socket: s }).catch(e => { peers.delete(s); throw e; }));
    return peers.get(s);
  };
  // A request that carries the owner credential never waits for the look at the other end of its connection (lsof and ps, seconds at 4+
  // jobs) past SAVE_WAIT_MS: the save lands, and when the look later names a build session the change is noted as refused and `undo`
  // puts the old value back. A request with no owner proof waits for the look in full.
  const saveNote = (route, ms, status, why) => log(`save ${status >= 400 ? 'refused' : 'slow'}: ${route} ${status} ${ms} ms: ${String(why).slice(0, 120)}`);
  const fromApp = async (req, what, to, undo = null) => {
    const look = caller(req), proven = owners.has(req);
    let c = proven ? await Promise.race([look.catch(() => null), new Promise(r => setTimeout(() => r(undefined), SAVE_WAIT_MS).unref())]) : await look;
    if (c === undefined) { // the look is still running: the save goes on, the look is judged when it ends
      look.then(late => { if (!late) return; noteRunnerChange(db, { what, by: `build session ${late.run}`, to, refused: true }, log); try { undo?.(); } catch (e) { log('api error', 'undo of', what, e); } }, () => {});
      return;
    }
    if (!c) return;
    noteRunnerChange(db, { what, by: `build session ${c.run}`, to, refused: true }, log);
    throw httpError(403, SESSION_REFUSAL, { code: 'build_session' });
  };
  // A new ticket or outcome from the agent of a build is refused (src/build-findings.mjs buildRefusal): the reviews file.
  const noBuildFiles = async req => {
    const c = await caller(req).catch(() => null), why = c && buildRefusal(db, c.run, tracker?.parentJob ?? outcomeJob, designApps());
    if (why) throw httpError(403, why);
    return c;
  };
  // The owner's own writes (an answer, a note) are stored as source ui: a build session may not make them (run id from caller()).
  const needRun = () => { if (!commandRun || (commandRun.on && !commandRun.on())) throw httpError(501, 'this engine runs no commands: the command cards are off'); };
  const owners = new WeakSet(); // requests that carried the owner credential, not the file token
  const ownerOnly = async (req, what) => {
    if (token && !owners.has(req)) throw httpError(401, `only the owner ${what}: this token opens no owner route`, { code: 'owner_only' });
    // The owner credential is proven above; the look at the process is a second guard and never holds the save past SAVE_WAIT_MS.
    const c = await Promise.race([caller(req), new Promise(r => setTimeout(() => r(null), SAVE_WAIT_MS).unref())]);
    if (c) throw httpError(403, `only the owner ${what}: a build session may not (run ${c.run})`, { code: 'owner_only' });
  };
  const phoneCall = async fn => {
    if (!configFile) throw httpError(409, 'no config file');
    try { return await fn({ run: tailscaleRun ?? phone.tailscale(), file: configFile, enginePort: server.address()?.port }); }
    catch (e) { throw e.status ? e : httpError(409, e.message); }
  };
  let order = laneOrder ?? []; // the saved list order of the work streams (PUT /api/lanes/order): the lists use it, and L ranks the streams by it
  const capacityUntil = () => { const t = db.capacityUntil(); return t > db.now() ? t : null; };
  // The one pause is the controller's: the engine passes `paused`, a function that asks it. A file the watcher has not accepted is no pause.
  const isPaused = () => facts().paused || (capacityUntil() ? `starts wait until ${clock(capacityUntil(), { now: db.now() })}, capacity` : db.guardReason() || false);
  // The heat of each machine (src/controller.mjs checkHeat): the machines that are hot, by the name a reason gives them, and the
  // Settings slots and the slots each machine may fill now, `local` for this machine and `remote` for the other one (with remote slots on).
  const heatView = () => {
    const h = db.heat(), far = facts().remote ?? null, local = far ? Math.max(0, L.total - far.slots) : L.total, remote = far ? limitOf(db, farKey(), far.slots) : 0;
    return { machines: h?.machines ?? [], slots: h?.slots ?? { local: { settings: local, total: local }, ...(far && { remote: { settings: remote, total: remote } }) } };
  };
  const laneView = () => {
    const used = usage(db, L, placeCtx().B);
    return { key: L.key, total: L.total, cap: L.cap, heat: heatView(), lanes: listed(L.lanes, order).map(l => ({ id: l.id, name: nameOf(l), values: l.catchAll ? [] : [...(l.values ?? [])], slots: l.slots, used: used[l.id] ?? 0, mode: modeOf(l), ...(l.catchAll ? { catchAll: true } : {}) })),
      pools: L.pools.map(p => ({ id: p.id, jobs: [...p.jobs], slots: p.slots, used: used[p.id] ?? 0, mode: modeOf(p) })) };
  };
  const headTest = () => {
    const parents = db.parentIds();
    return t => outcomeKey(t) === t.id || (parents.has(t.id) && !t.parent);
  };
  // The one ticket read shape (list, detail, replies, stream): lane is the computed lane, explain the waiting reason, and an
  // outcome head (a goal, or a parent with no parent) also carries its order, its position from 0 inside its lane.
  // The shared state of a batch is built once and passed to every row.
  // One read of every ticket serves the board and every reason. The pages of one list (and the polls of several windows) reuse it
  // while nothing in the database has changed: rebuilding it per page kept the engine busy enough to starve its tick.
  // The memo is keyed on the database's change number (the tick's own key for its ticket list), the pause and the layout, and lives at
  // most MEMO_MS more for the reasons that count time (a watch's next look, the days a ticket waits). That life counts from the memo's
  // build, so it is long enough to cover the reads of several act writes: at 2 s, most whole-board reads after an act built the board
  // again (live 2026-12-20, 3 jobs: 4 of 7 reads, each about 50 ms on a board of 3,200 tickets). The whole placed list is built once
  // per memo, so the list pages and the lane and stats polls read no ticket between two board changes.
  // The memo also outlives the writes that changed only what a running agent does now (a run's act, written up to every 1.5 s by each
  // agent, and each one sends every window a board read): no reason, lane or order reads it, so only `now` and the rows that show it
  // are made again. So does a step write that leaves the waiting steps as they were (stepSig below). A write to any other table, to
  // any other field of a run, or to a waiting step, builds the memo again.
  let placeMemo = null;
  // The last list a memo held, kept when a newer memo without a list takes its place (any read that needs the board makes one): a page read that
  // may be cut from a held list takes this one, and never builds the whole list because the memo moved on.
  let lastList = null;
  const store = db.shared ?? db; // the rows as the store keeps them, read only: the list copies none of them
  const MEMO_MS = 30_000;
  const CARD_CHECK_INS = 7; // the newest check-ins a line card in the list draws
  const ACT_ONLY = new Set(['act', 'act_at', 'pool', 'change', 'claim_until']);
  const runSig = r => JSON.stringify(Object.entries(r).filter(([k]) => !ACT_ONLY.has(k)));
  // A step write is read the same way: the list reads steps only through the waiting steps (a reason names what a wait reads) and the
  // runs that only re-check a wait (they hold no slot in the start plan). A running job writes its step about every 30 s, and each
  // write built the board again (main after pull request 427: two builds in each 10 s with one job, 10.6 percent busy on the CI Mac).
  const stepSig = () => JSON.stringify([[...checkingRuns(db)].sort(), db.raw.prepare("SELECT run, id, output, at FROM steps WHERE state='waiting' ORDER BY run, id").all()]);
  // An entry is read the same way: the list reads only the parts named here, so a note, a status or a proof on a ticket changes no row.
  const LIST_ENTRIES = [...PLACE_ENTRIES, 'entries:made', 'entries#sample'];
  const listEntries = () => db.viewMemo('listEntries', LIST_ENTRIES, () => ({}));
  // The parts of the entries that move the row of another ticket: all of them but a proof reading, which is read by its own outcome only.
  const farEntries = () => db.viewMemo('farEntries', LIST_ENTRIES.filter(x => x !== 'entries#sample'), () => ({}));
  const actsOnly = (m, change) => Math.max(db.topChange('runs'), db.topChange('steps'), db.topChange('entries')) === Number(change)
    && m.entries === listEntries() && ['tickets', 'outcomes', 'lines', 'alarms', 'lessons'].every(t => db.topChange(t) <= m.change)
    && db.changesAfter('runs', m.change).every(r => m.runs.get(r.id) === runSig(r)) && (db.topChange('steps') <= m.change || stepSig() === m.steps);
  // The place in line of a waiting proof check or review (src/here-wait.mjs): the line is a store value that moves no change number, so a
  // kept list is patched when it moves, and a row gets `hereLine` once for the whole list, never for each ticket.
  const withLine = (r, v) => { const { hereLine: _was, ...rest } = r; return v ? { ...rest, hereLine: v } : rest; };
  const linePatched = memo => {
    const q = db.kv(HERE_QUEUE), here = hereLines(db), { list, pages, ...was } = memo.ctx, moved = [];
    const rows = list?.map((r, i) => (JSON.stringify(r.hereLine ?? null) === JSON.stringify(here.get(r.id) ?? null) ? r : (moved.push(i), withLine(r, here.get(r.id)))));
    const kept = pages && new Map([...pages].filter(([k]) => { const [o, n] = k.split(':').map(Number); return !moved.some(i => i >= o && i < o + n); }));
    return { ...memo, q, ctx: { ...was, here, ...(rows && { list: rows }), ...(kept && { pages: kept }) } };
  };
  // `held` ({ maxAge, saved }): a read that takes the memo as it is while it is under maxAge ms old and not older than the save `saved`, though the
  // board moved since. The ticket reader asks so (src/front-ticket.mjs rebuilds the memo on its own clock), so a read of a ticket never waits for a
  // whole board build that a job's write made necessary. `placeStale` says the last ctx given was behind the board.
  let placeStale = false;
  const placeCtx = held => {
    const change = db.meta('change'), paused = isPaused(), at = Date.now();
    placeStale = false;
    if (held && placeMemo && placeMemo.change !== change && placeMemo.paused === paused && placeMemo.L === L && at - (placeMemo.seen ?? placeMemo.at) < held.maxAge && Number(placeMemo.change) >= held.saved) { placeStale = true; return placeMemo.ctx; }
    if (placeMemo && placeMemo.paused === paused && placeMemo.L === L && at - placeMemo.at < MEMO_MS) {
      if (placeMemo.q !== db.kv(HERE_QUEUE)) placeMemo = linePatched(placeMemo);
      if (placeMemo.change === change) { placeMemo.seen = at; return placeMemo.ctx; } // it was the board as it is now at this moment: its age for a held read counts from here, not from its build
      if (actsOnly(placeMemo, change)) {
        const { list, pages, ...was } = placeMemo.ctx, now = nowOf(db, labelOf), same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
        // A page of the list keeps its bytes when no row on it shows a new act: one act changes one page, not the seven of the board.
        const moved = [], rows = list?.map((r, i) => (same(r.now, now.get(r.id)) ? r : (moved.push(i), { ...r, now: now.get(r.id) ?? null })));
        const kept = pages && new Map([...pages].filter(([k]) => { const [o, n] = k.split(':').map(Number); return !moved.some(i => i >= o && i < o + n); }));
        const ctx = { ...was, now, ...(list && { list: rows }), ...(kept && { pages: kept }) };
        placeMemo = { ...placeMemo, change, ctx, seen: at };
        return ctx;
      }
    }
    const all = db.tickets();
    const ctx = { all, byId: new Map(all.map(t => [t.id, t])), B: board(db, L, all), isHead: headTest(), why: explainer(store, L, { paused, all, seat, remote: facts().remote ?? null }), now: nowOf(db, labelOf), filed: db.filedOutcomes(), stops: db.stops(), here: hereLines(db) };
    if (placeMemo?.ctx.list) lastList = { change: placeMemo.change, paused: placeMemo.paused, L: placeMemo.L, at: placeMemo.seen ?? placeMemo.at, ctx: { all: placeMemo.ctx.list, list: placeMemo.ctx.list, pages: placeMemo.ctx.pages } };
    placeMemo = { change, paused, L, at, q: db.kv(HERE_QUEUE), ctx, runs: new Map(db.openRuns().map(r => [r.id, runSig(r)])), steps: stepSig(), entries: listEntries() };
    return ctx;
  };
  // The whole list reads every outcome's lines in one query, not one per ticket.
  // Each proof line also carries what its card draws (proofView's `nextCheck` and `typedProof`, the newest 7 check-ins), read for
  // the whole list at once: the store reads do not grow with the count of proof lines.
  // Only the lines of the `of` tickets are worked out, but each reads the whole board: a finished ticket under an outcome moves its lock.
  // An outcome's lines are kept while nothing they were made from moved (src/line-keep.mjs). `touched`: the tickets written since the
  // last build, or null when that is not known.
  const keptLines = lineKeep();
  const listLines = (all, of = all, { byId = new Map(all.map(t => [t.id, t])), touched = null } = {}) => {
    const want = new Set(of.map(t => t.id)), lines = new Map([...db.allLines()].filter(([id]) => want.has(id))), now = db.now();
    const picks = picksOf(db, listReads(store, all, lines), lines);
    const proofs = new Map([...lines].filter(([, ls]) => ls.some(l => l.proof)));
    const { of: views } = keptLines.build({ lines: proofs, ids: new Set(byId.keys()), touched, parentOf: id => byId.get(id)?.parent, events: db.newestEvent(), eventsAfter: db.proofEventsAfter, now, reads: asked => listReads(store, all, asked), work: (r, id, ls) => {
      const value = new Map();
      let next = Infinity;
      for (const l of ls) if (l.proof) {
        const { nextCheck, typedProof } = proofView(r, id, l, now);
        if (nextCheck > now) next = Math.min(next, nextCheck);
        value.set(l.line, { nextCheck, typedProof: { ...typedProof, checkIns: newestItemsOnly(typedProof.checkIns.slice(-CARD_CHECK_INS)) } });
      }
      return { value, next };
    } });
    return new Map([...lines].map(([id, ls]) => [id, ls.map(l => {
      const pick = picks.get(pickKey(id, l.line)) ?? null;
      if (!l.proof) return pick ? { ...l, pick } : l;
      return { ...l, pick, ...views.get(id).get(l.line) };
    })]));
  };
  // The list keeps a check-in's named items only on the newest check-in that has them: they are most of its bytes.
  const newestItemsOnly = checkIns => {
    const newest = checkIns.findLastIndex(c => c.items);
    return checkIns.map((c, i) => { if (i === newest || !c.items) return c; const { items: _items, itemsCut: _cut, ...rest } = c; return rest; });
  };
  // A done or stopped ticket keeps its worked-out row (its lines with their proofs, its reason, its filings) until its own record, its
  // lines, its entries, a run of it or its steps change. The catch-up works out the CATCHUP_ROWS longest-kept rows older than KEEP_MS
  // again with each read, so nothing that moved without a write here, such as a clock, stays old, and no read rebuilds the whole board. The open tickets are worked out each time: their order and their
  // waits depend on each other. A row whose other facts (lane, order, holders) are as they were is the same object, so the list's
  // readers (heldRows) pass it without writing it to JSON again.
  const KEEP_MS = 40_000, CATCHUP_ROWS = 100;
  let rowKeep = null; // { change, L, paused, rows: Map id -> { sig, row, at }, open: Map id -> row, fullAt, far, runs, steps }
  // The open tickets to work out again when proof readings are all that came since the last build: each ticket written since, with its parent,
  // its children and the tickets they block. Null: something else moved, or MEMO_MS passed since every open row was worked out (their reasons also
  // read clocks and the machine's state), so all are. A reading came about every 6 s and worked out all 700 open rows (live 2026-12-30).
  const sameMap = (a, b) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
  const nearOnly = (keep, touched, ctx, at) => {
    if (!keep?.open || at - keep.fullAt >= MEMO_MS || at < keep.fullAt || keep.far !== farEntries()) return null;
    if (!['tickets', 'outcomes', 'lines', 'alarms', 'lessons'].every(t => db.topChange(t) <= keep.change)) return null;
    if (keep.steps !== placeMemo.steps || !sameMap(keep.runs, placeMemo.runs)) return null;
    const near = new Set(touched);
    for (const id of touched) { const p = ctx.byId.get(id)?.parent; if (p) near.add(p); }
    const roots = new Set(near);
    for (const t of ctx.all) if (roots.has(t.parent) || (t.blockers ?? []).some(b => roots.has(b))) near.add(t.id);
    return near;
  };
  const touchedSince = change => {
    const out = new Set();
    for (const [table, key] of [['tickets', 'id'], ['entries', 'ticket'], ['runs', 'ticket'], ['lines', 'outcome'], ['outcomes', 'id']]) for (const r of db.changesAfter(table, change)) out.add(r[key]);
    for (const { ticket } of db.raw.prepare('SELECT DISTINCT r.ticket FROM steps s JOIN runs r ON r.id = s.run WHERE s.change > ?').all(change)) out.add(ticket);
    return out;
  };
  const CLOSED = new Set(CLOSED_STAGE);
  // A read writes nothing: the rows a catch-up found moved are counted by the engine's own timer, never inside the read that found them.
  let catchupPending = null;
  const noteCatchup = (at, moved) => {
    if (catchupPending) { catchupPending.moved += moved.length; return; }
    catchupPending = { at, moved: moved.length, tickets: moved.slice(0, 20) };
    const flush = setTimeout(() => {
      const p = catchupPending; catchupPending = null;
      try { db.addEvent({ key: `rows-catchup:${p.at}`, source: 'engine', type: 'rows.catchup', payload: { moved: p.moved, tickets: p.tickets } }, { handled: true }); } catch {}
    }, 0);
    flush.unref?.();
  };
  const placedAll = () => {
    const ctx = placeCtx();
    if (ctx.list) return ctx.list;
    const at = Date.now(), change = db.meta('change'), paused = isPaused(), far = farEntries();
    const keep = rowKeep && rowKeep.L === L && rowKeep.paused === paused ? rowKeep : null;
    const touched = keep ? touchedSince(keep.change) : null, rows = new Map();
    const due = new Set(keep ? [...keep.rows].filter(([, k]) => at - k.at >= KEEP_MS).sort((a, b) => a[1].at - b[1].at).slice(0, CATCHUP_ROWS).map(([id]) => id) : []);
    const near = keep ? nearOnly(keep, touched, ctx, at) : null, json = v => JSON.stringify(v ?? null);
    const asWas = t => { const r = near && !near.has(t.id) ? keep.open.get(t.id) : null; return r && json(r.now) === json(ctx.now.get(t.id)) && json(r.hereLine) === json(ctx.here.get(t.id)) ? r : null; };
    const still = new Map(), openRows = new Map();
    if (near) for (const t of ctx.all) { const r = asWas(t); if (r) still.set(t.id, r); }
    const open = ctx.all.filter(t => !still.has(t.id) && !(keep && CLOSED.has(t.stage) && !ctx.now.get(t.id) && !touched.has(t.id) && !due.has(t.id) && keep.rows.has(t.id)));
    const worked = new Map(placed(open, { ...ctx, lines: listLines(ctx.all, open, { byId: ctx.byId, touched }) }).map(r => [r.id, r]));
    ctx.list = ctx.all.map(t => {
      let row = still.get(t.id) ?? worked.get(t.id);
      if (!row) {
        const was = keep.rows.get(t.id), fresh = placedCheap(t, ctx), sig = JSON.stringify(fresh), wasSig = was.sig ?? JSON.stringify(cheapOf(was.row));
        if (sig === wasSig) row = was.row;
        else { const { order: _o, holdsWork: _h, ...rest } = was.row; row = { ...rest, ...fresh }; }
        rows.set(t.id, { sig, row, at: was.at });
      } else if (CLOSED.has(t.stage) && !ctx.now.get(t.id)) rows.set(t.id, { sig: null, row, at });
      else openRows.set(t.id, row);
      return row;
    });
    // A row the catch-up found moved (by a clock or by a write the change log missed) is counted in the event log.
    const moved = [...due].filter(id => rows.has(id) && !touched.has(id) && JSON.stringify(rows.get(id).row) !== JSON.stringify({ ...keep.rows.get(id).row, ...cheapOf(rows.get(id).row) }));
    if (moved.length) noteCatchup(at, moved);
    rowKeep = { change, L, paused, rows, open: openRows, fullAt: near ? keep.fullAt : at, far, runs: placeMemo.runs, steps: placeMemo.steps };
    lastList = null; // the memo holds the newest list now: the one before it is let go, so the reader never holds two lists
    watcher.built();
    return ctx.list;
  };
  // A page of the list as sent, kept with the memo: the pages and the windows that read the board after one change send the same
  // bytes, so the list is written to JSON once per change and page, not once per read (live 2026-12-20: three app pages each read
  // the whole board, seven pages of 500, after each agent step).
  // With `short` (?closed=short), a closed ticket (done or stopped) is sent as a short row: the board draws a closed card, counts it and
  // reads it as a blocker from these fields alone, and its text, lines and reasons are most of the list's bytes (a board of 3,200
  // tickets, most of them closed, is about 12.5 MB whole). Every ticket stays in the list at its place, so the total and the pages
  // are the same; GET /api/tickets/:id gives the whole ticket. A closed ticket a run works on now keeps its whole row, and so does a
  // closed card of its own (a ticket with tickets under it, or one under none): the window draws it from its Done-when lines, so a short
  // row made it read each of them alone (live 2026-12-30: 1,256 reads in 55 seconds, about 39% of the engine's main thread).
  const closedRow = heads => t => (!CLOSED_STAGE.includes(t.stage) || t.now || !t.parent || heads.has(t.id) ? t
    : { id: t.id, title: t.title, stage: t.stage, intent: t.intent, parent: t.parent, line: t.line, created: t.created, opened: t.opened, updated: t.updated, blockers: t.blockers, short: true });
  // The reading of one served short page: its rows are the full rows at their places, a closed row keeps every short field as it
  // was and has no text, an open row is whole.
  const lightDiff = (full, sent) => {
    const keys = ['id', 'title', 'stage', 'intent', 'parent', 'line', 'created', 'opened', 'updated', 'blockers'];
    let d = sent.length === full.length ? 0 : 1;
    sent.forEach((r, i) => { const t = full[i]; if (!t || r.id !== t.id) d++; else if (r.short ? keys.some(k => JSON.stringify(r[k]) !== JSON.stringify(t[k])) || ['body', 'lines', 'reasons'].some(k => k in r) : JSON.stringify(r) !== JSON.stringify(t)) d++; });
    return { ok: d === 0, detail: `${d} difference(s) between the short list and a full read`, each: true };
  };
  // Whether this short read is compared: a read of the whole list always is (the live look, every 10 minutes: src/trial-window.mjs), a page
  // once in PAGE_CHECK_MS. A page is cut from the list by one function, so a check of every page found nothing more, and it held the main
  // thread for up to a fifth of its time (live 2026-12-30).
  const PAGE_CHECK_MS = 5 * 60_000, pageChecked = new Map();
  const checkDue = (whole, offset, limit) => {
    const key = `${offset}:${limit}`, at = Date.now();
    if (!whole && at - (pageChecked.get(key) ?? -Infinity) < PAGE_CHECK_MS) return false;
    if (!whole) { if (pageChecked.size >= 200) pageChecked.clear(); pageChecked.set(key, at); }
    return true;
  };
  const headsOf = ctx => (ctx.heads ??= new Set(ctx.all.map(t => t.parent).filter(Boolean))); // the tickets with tickets under them, once per change
  // `held` ({ maxAge, saved }): the list of the memo as it is, while it is under maxAge ms old and not older than the save `saved`, though the board moved
  // since (the reader thread builds that list on its own clock, src/front-ticket.mjs): a read of a new page never waits for the build a job's write made
  // necessary (150 to 330 ms at 9,000 tickets, a second when cold).
  let listBehind = null;
  const MAX_PAGES = 24;
  const listPage = (offset, limit, short = false, held = null) => {
    listBehind = null;
    const last = held && !placeMemo?.ctx.list && lastList && lastList.L === L && lastList.paused === isPaused() && Date.now() - lastList.at < held.maxAge && Number(lastList.change) >= held.saved ? lastList : null;
    let ctx = last ? last.ctx : held ? placeCtx(held) : null;
    if (last) listBehind = last.change; else if (ctx && placeStale && ctx.list) listBehind = placeMemo.change; else ctx = null;
    const list = ctx?.list ?? placedAll();
    ctx ??= placeCtx();
    const key = `${offset}:${limit}${short ? ':short' : ''}`; // the memo placedAll built or kept, so the pages and the list are one
    const rows = list.slice(offset, offset + limit), cut = () => Buffer.from(JSON.stringify(short ? rows.map(closedRow(headsOf(ctx))) : rows)); // bytes, so a send encodes nothing
    // A write between the list and this context gives a newer context than the list: its pages are kept only when it holds this list.
    if (ctx.list !== list) return { total: list.length, body: cut(), rows };
    const pages = (ctx.pages ??= new Map());
    if (!pages.has(key)) {
      if (pages.size >= MAX_PAGES) pages.delete(pages.keys().next().value); // a window asks pages of many sizes: the oldest goes, so one list never holds a copy of it for each
      pages.set(key, cut());
    }
    return { total: list.length, body: pages.get(key), rows }; // `rows`: the list this page was cut from
  };
  // A sign holds work when nothing before it is still open: no card that links into the signed outcome (a blocker of it or of a
  // ticket under it, outside it) is open, so the sign is now what work waits on. A signed outcome with nothing before it holds work at once.
  const under = id => { const all = [id]; for (let i = 0; i < all.length; i++) for (const k of db.children(all[i])) if (!all.includes(k.id)) all.push(k.id); return all; };
  const holdsWork = (t, B) => {
    if (!t.signed) return false;
    const inside = new Set(under(t.id));
    return ![...inside].some(id => (db.ticket(id)?.blockers ?? []).some(b => !inside.has(b) && db.ticket(b) && B.place.get(outcomeKey(db.ticket(b)))?.done === false));
  };
  // The facts of a row that other tickets move (its holders, its lane and its place in line): worked out again for a kept row.
  const cheapOf = r => ({ heldBy: r.heldBy, lane: r.lane, ...('order' in r ? { order: r.order, holdsWork: r.holdsWork } : {}) });
  const placedCheap = (t, { B, isHead, byId }) => {
    const p = B.place.get(outcomeKey(t));
    return { heldBy: holdersOf(store, t, B, byId), lane: p?.lane ?? null, ...(p && isHead(t) ? { order: p.pos, holdsWork: holdsWork(t, B) } : {}) };
  };
  // The holds that keep a review from starting whatever its time: until one lifts, the outcome has no next review time. `refile`: a
  // line with no proof holds the review until it gets one (src/legacy-hold.mjs).
  const HELD = new Set(['signed', 'intent', 'question', 'unfiled', 'refile', 'billing', 'tracker', 'no-stream', 'nojob', 'norepo', 'tworepos', 'unknownrepo']);
  const offLane = id => { const l = [...L.lanes, ...L.pools].find(x => x.id === id); return !!l && modeOf(l) === 'off'; };
  // Each line of an open outcome review carries `nextLook`: the time of its next look (src/gap-lines.mjs lineLooks), or null.
  const withLooks = (ls, t, held) => {
    if (t.job !== 'review' || CLOSED.has(t.stage)) return ls;
    const at = held ? new Map() : lineNextLooks(store, t);
    return ls.map(l => ({ ...l, nextLook: at.get(l.line)?.at ?? null, nextLookWhy: at.get(l.line)?.reason ?? null }));
  };
  const placed = (tickets, { B, isHead, why, now, filed, stops, here = hereLines(db), lines = null, byId = null } = placeCtx()) => tickets.map(t => {
    const p = B.place.get(outcomeKey(t));
    const { code, text, on } = why.explain(t);
    const out = { ...t, heldBy: holdersOf(store, t, B, byId), roles: t.roles ?? [], line: t.line ?? null, signed: !!t.signed, lane: p?.lane ?? null, explain: text, ...(on && { blockedBy: on }), ...(here.get(t.id) && { hereLine: here.get(t.id) }), ...(t.job === 'review' && !CLOSED.has(t.stage) && { nextReview: on || HELD.has(code) || offLane(p?.lane) ? null : nextReview(store, t) }), lines: withLooks(lines ? lines.get(t.id) ?? [] : db.lines(t.id), t, on || HELD.has(code) || offLane(p?.lane)), now: now.get(t.id) ?? null, filed: filed.get(t.id) ?? [], stopped: stops.get(t.id) ?? null };
    return p && isHead(t) ? { ...out, order: p.pos, holdsWork: holdsWork(t, B) } : out;
  });
  // The open outcomes ("Parent:" heads) of each work stream, for a draft's fates (scripts/check-filing.mjs --draft).
  const openHeads = () => {
    const { B, all, isHead } = placeCtx(), byId = new Map([...L.lanes, ...L.pools].map(l => [l.id, l]));
    return all.filter(x => ['open', 'held'].includes(x.intent) && isHead(x) && /^\s*parent:/i.test(x.title ?? '') && !B.unplaced(x) && byId.get(B.route(x)) && !byId.get(B.route(x)).catchAll)
      .map(x => ({ id: x.id, title: x.title, stream: B.route(x) }));
  };
  // The filing check of an outcome on the board as the scheduler places it now (labels: the tracker's read, none for no label rule).
  const filingOf = (t, read = { team: t.team ?? null, labels: null }) => {
    const { B, all, isHead } = placeCtx(), byId = new Map([...L.lanes, ...L.pools].map(l => [l.id, l]));
    const streamOf = x => { const l = !B.unplaced(x) && byId.get(B.route(x)); return l ? { id: l.id, mode: modeOf(l) } : null; };
    // The other open outcomes ("Parent:" heads, not loose work) in its work stream: the filing states a fate for each.
    // Only the outcomes that were open when this one was filed need a fate: an outcome filed after it never makes it fail (a tie in
    // time keeps the board's order).
    const own = streamOf(t)?.id, at = new Map(all.map((x, i) => [x.id, i]));
    const before = x => x.created == null || t.created == null || x.created < t.created || (x.created === t.created && at.get(x.id) < at.get(t.id));
    const beside = own ? all.filter(x => x.id !== t.id && before(x) && ['open', 'held'].includes(x.intent) && isHead(x) && /^\s*parent:/i.test(x.title ?? '') && streamOf(x)?.id === own).map(x => ({ id: x.id, title: x.title })) : [];
    const every = db.tickets(), crossing = (w, b) => crossingOf(every, w, b);
    return checkFiling(t, db.children(t.id), { streamOf, repos: Object.keys(repos ?? {}), labels: read.labels, team: read.team, beside, childrenOf: db.children, crossing, home: rules.filing?.alarms?.under ?? null, board: every, rows: db.lines(t.id) });
  };
  const outcomeKeyOf = (id, ctx) => {
    if (ctx.B.place.has(id) && db.outcome(id)) return id;
    const t = db.ticket(id);
    return t && ctx.isHead(t) ? outcomeKey(t) : null;
  };
  const updater = () => { if (!updates) throw httpError(409, 'this engine has no updater'); return updates; };

  const streamOf = id => { if (!L.lanes.some(l => l.id === id)) throw httpError(404, 'no work stream'); return id; };
  // One layout item written or taken away; only an accepted write sends `layout` on the stream (a refusal throws first).
  const layouts = layoutSaver(db, { log });
  const limits_ = limitSaver(db, { log });
  const answers_ = answerSaver(db, { log });
  const writeLayout = ({ id, kind, item }, value) => {
    const out = { stream: streamOf(id), ...layouts.write(id, kind, item, value) };
    watcher.layout(id);
    return out;
  };
  // The one code read of a new proof at filing (src/filing-read.mjs): the reader of a scheduled check, stopped at the filing's limit.
  const filingRead = (p, { limit }) => codeRead(p, { sync: syncCheckouts, ctx: { slug: n => repos?.[n]?.github, checkouts: Object.values(repos ?? {}).map(r => r?.path).filter(Boolean), commandTimeout: limit, ...proofCtx } });
  // The one ticket door (src/filing-door.mjs), for POST /api/filing and the Chat tab alike: the plan is checked against the board as
  // it would be filed, before any write.
  const door = async (plan, { session = false } = {}) => {
    if (!tracker?.create) throw httpError(409, 'this engine has no tracker to file in');
    const byId = new Map([...L.lanes, ...L.pools].map(l => [l.id, l])), parentJob = tracker.parentJob ?? outcomeJob ?? REVIEW_JOB;
    const all = db.tickets(), B = board(db, L, all), keys = Object.keys(repos ?? {});
    const streamsFor = (o, ts) => {
      const added = new Set([o, ...ts].map(x => x.id)), V = board(db, L, [...all.filter(x => !added.has(x.id)), o, ...ts]);
      return x => { const l = !V.unplaced(x) && byId.get(V.route(x)); return l ? { id: l.id, mode: modeOf(l) } : null; };
    };
    // The work stream list: everything placed there; the door keeps the open outcomes by its one test (isOpenOutcome). Not the place's
    // own done mark: an open outcome whose children are all done (its review is next) is still open, and a closed head with an open
    // child must reach the door for its note.
    const inStream = stream => [...B.place.values()].filter(p => p.lane === stream).map(p => p.id);
    // The team the plan files in (src/filing-door.mjs planTeam): the team of `into` or the parent, else the team that holds most of
    // the work stream's outcomes. Its labels are read before any write, so a repo: label that team lacks is a fault of the first
    // answer, beside every other one. No team (a stream with no outcome yet): the tracker's first team, for the read and the write.
    const team = planTeam(db, plan, { streamsFor, inStream, parentJob }) ?? undefined;
    let read = { team: team ?? null, labels: null };
    try { if (tracker.labels) read = await tracker.labels(team); }
    catch (e) { throw httpError(502, `the tracker did not answer: ${String(e.message ?? e).slice(0, 160)}`); }
    return fileFiling(db, { tracker, repos: keys, home: rules.filing?.alarms?.under ?? null }, plan, { streamsFor, inStream, parentJob, streams: [...L.lanes, ...L.pools].filter(l => !l.catchAll).map(l => ({ id: l.id, mode: modeOf(l) })), home: rules.filing?.alarms?.under ?? null, repos: keys, labels: read.labels, team: read.team, teamFrom: team, screen: rules.screen, machines: withEngine(rules.filing?.machines), repoInfo: repos ?? undefined, browserApps,
      session, ...(session && { read: filingRead }) });
  };
  // The ticket and Done-when line a proof route names (its number or key); 404 when either is missing.
  const lineOf = ({ id, line }) => {
    if (!db.ticket(id)) throw httpError(404, 'no ticket');
    const l = db.lines(id).find(x => String(x.line) === line || (x.key && x.key === line));
    if (!l) throw httpError(404, 'no such Done-when line');
    return { l };
  };
  // The proof door (PUT and trial) takes an outcome only: a work ticket is refused (409 not_an_outcome), naming its outcome when it has one.
  const outcomeOnly = id => {
    const t = db.ticket(id);
    if (isOutcome(db, t, tracker?.parentJob ?? outcomeJob ?? REVIEW_JOB)) return;
    const up = t.outcome ?? t.parent;
    throw httpError(409, up ? `${id} is a work ticket: send the proof to its outcome ticket ${up}` : `${id} is a work ticket, not an outcome: send the proof to an outcome ticket`, { code: 'not_an_outcome' });
  };
  // When the first build ticket under line l was done (ms), or null with none: a reading before it is from before the work. The time is
  // the ticket's own record of it; `updated` moves with every later write, so it serves only a ticket with no such record.
  const firstDone = (r, id, l) => {
    const done = fixesDone(ticketsUnder(r, id, l.line), l.line);
    if (!done.length) return null;
    const first = r.firstDone(done.map(t => t.id)), at = done.map(t => first.get(t.id) ?? t.updated).filter(Number.isFinite);
    return at.length ? Math.min(...at) : null;
  };
  // The date the step's own words hold (ms), or null. A date the words name is that day; "within N days" counts from when the line
  // was stored, which only its stored date knows, until the owner's "Watch 30 more days" moves that date: then it is no longer the words'.
  const goalOf = (id, l) => {
    const at = goalDate(l.text, 0);
    if (at === goalDate(l.text, DAY)) return at;
    const moved = l.due != null && db.entries(id, 'note').some(e => e.key.startsWith('watched:') && Math.abs(l.due - e.at - DEFAULT_POLICY.watchDays * DAY) < 60_000);
    return moved ? null : l.due ?? null;
  };
  // A proof line's view, the one GET /api/tickets and GET /api/tickets/:id both give: `typedProof` (its proof with its state, lock,
  // check-ins and edits: src/proof-typed.mjs typedView, and `next`, its next check by the scheduler's own rule: src/proof-schedule.mjs
  // nextCheckOf), `nextCheck` (that check's time in ms, or null), and `locked` and `waitsFor` (src/proof-look.mjs lockOn). `r` is the
  // store, or the list's reader (listReads), which reads each kind once for the whole list.
  const proofView = (r, id, l, now) => {
    const lock = lockOn(r, id, l), next = nextCheckOf(r, id, l, { lock, now }), { locked, waitsFor } = lock;
    const live = stateOf(r, id, l, lock, now);
    const v = { ...l, locked, waitsFor, live, samples: r.checkIns(id, l.line, { manual: true }), waitsOn: live.waitsOn ?? null, firstDone: firstDone(r, id, l), goalDate: goalOf(id, l) };
    return { nextCheck: next?.at ?? null, locked, waitsFor, typedProof: { ...typedView(v, now), next } };
  };
  // Each line of an outcome with its proof in one shape (GET /api/tickets/:id): proofView's fields, and `parents` (the numbers of the
  // lines its After row names). A line with no proof gives them empty, its `nextCheck` the stored next look of a line at wait, and `held` while it is held.
  const lineViews = id => {
    const lines = db.lines(id), tree = lineTree(lines), now = db.now(), picks = picksOf(db, db, new Map([[id, lines]])), outcome = db.ticket(id);
    // A line with no proof on an open outcome is held until it gets one (src/legacy-hold.mjs): `held` is the words a person reads.
    return lines.map((l, i) => ({ ...l, parents: tree[i].parents, pick: picks.get(pickKey(id, l.line)) ?? null, ...(lineHeldText(outcome, l) ? { held: lineHeldText(outcome, l) } : {}), ...(l.proof ? proofView(db, id, l, now)
      : { nextCheck: l.state === 'wait' ? l.next ?? null : null, locked: false, waitsFor: 0, typedProof: null }) }));
  };
  const proofLine = params => {
    const { l } = lineOf(params), v = lineViews(params.id).find(x => x.line === l.line);
    return { line: l.line, key: l.key ?? null, ...(v.typedProof ?? { proof: null }) };
  };
  // What a proof save names: who makes it, and what the one proof writer checks a draft against.
  const editor = b => {
    if (typeof b.by !== 'string' || !b.by.trim()) throw httpError(400, 'by is required: "owner", or the name of the agent that edits', { code: 'no_by' });
    return b.by.trim();
  };
  const writerRules = () => ({ machines: withEngine(rules.filing?.machines), repos: Object.keys(repos ?? {}), repoInfo: repos ?? undefined });
  const routes = [
    // The page names the commit and branch the app shows (src/page-source.mjs), so a page that is not the shipped one is seen.
    // Answered by the engine alone (the front process never keeps it): the engine is alive, and how old its last pass is.
    { method: 'GET', path: '/api/alive', handler: ({ res }) => json(res, 200, { alive: true, pass: passAt, passAgeMs: passAt ? Date.now() - passAt : null }) },
    { method: 'GET', path: '/api/version', handler: async ({ res }) => json(res, 200, { version: VERSION, api: API_VERSION, page: await servedPage(web) }) },
    // Updates, for the app: is a newer engine out, install it now (even when auto is off), and the auto switch.
    { method: 'GET', path: '/api/update', handler: async ({ res }) => {
      if (live) publish({ update: await updater().status() });
      if (!facts().update) throw httpError(409, 'this engine has no updater');
      json(res, 200, facts().update);
    } },
    { method: 'POST', path: '/api/update', handler: async ({ res }) => json(res, 200, await updater().run()) },
    // What is new: the notes feed of the newest release (app and engine notes), only the entries newer than ?since=<version>, newest first.
    { method: 'GET', path: '/api/notes', handler: async ({ url, res }) => {
      const since = url.searchParams.get('since');
      if (since !== null && !/^v?\d+\.\d+\.\d+$/.test(since)) throw httpError(400, 'since must be a version such as 1.4.0');
      let feed;
      try { feed = await updater().notes(); } catch (e) { if (e.apiError) throw e; throw httpError(502, `the notes feed could not be read: ${e.message ?? e}`); }
      json(res, 200, { entries: notesSince(feed, since) });
    } },
    // A note's picture (a release file the feed links), served as an svg so the What's new page draws it: GitHub serves it as
    // octet-stream, which no browser draws in an <img>. Open like a blob, so an <img> needs no token; it reads only the
    // repository's own release files. Kept on disk (src/note-pictures.mjs), as a release file does not change; a sandbox CSP stops any script.
    { method: 'GET', path: '/api/notes/pictures/:tag/:name', handler: async ({ params, res }) => {
      const { tag, name } = params;
      if (!/^[\w.-]{1,64}$/.test(tag) || /^\.+$/.test(tag) || !/^[\w.-]{1,200}\.svg$/.test(name)) throw httpError(400, 'a picture is a release tag and an .svg file name');
      const read = updater().picture;
      if (!read) throw httpError(409, 'this engine cannot read note pictures');
      let data;
      try { data = await read(tag, name); } catch (e) { throw e.apiError ? e : httpError(e.status === 404 ? 404 : 502, `the picture could not be read: ${e.message ?? e}`); }
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox" });
      res.end(data);
    } },
    { method: 'PUT', path: '/api/update/auto', handler: async ({ req, res }) => {
      const { auto } = await body(req);
      if (typeof auto !== 'boolean') throw httpError(400, 'auto must be true or false');
      json(res, 200, { auto: updater().setAuto(auto) });
    } },
    // The app restarts the engine when the settings it gives the engine at start changed: the answer goes out first,
    // then the same restart an update runs (jobs handed over, claim released). The engine runs it once.
    { method: 'POST', path: '/api/engine/restart', handler: ({ res }) => {
      const u = updater();
      json(res, 202, { restarting: true });
      setTimeout(() => u.restart(), 200);
    } },
    { method: 'GET', path: '/api/tickets', handler: ({ url, req, res }) => {
      // `all=1` answers the whole list in one response, from one list at one change number: a read made of pages is torn by a board that
      // moves between two requests (a row slips to the next page), so the reader's held board is compared with this read.
      const whole = url.searchParams.get('all') === '1', closed = url.searchParams.get('closed');
      const { limit, offset } = whole ? { limit: Number.MAX_SAFE_INTEGER, offset: 0 } : page(url, 100);
      if (closed !== null && closed !== 'short') throw httpError(400, 'closed must be short');
      // With the `light-window` change (`light`: { on, reading }) the short list is sent only while it is on; off, a full read answers.
      // A read of the whole short list adds one live reading, and so does each page once in 5 minutes (checkDue): the short rows equal the full ones in the fields they keep, and carry no text. The page is
      // read against the list it was cut from: a write of another process after the cut builds a newer list, and that is no difference.
      const short = closed === 'short' && (!light || light.on());
      const maxAge = Number(req.headers['x-held-ok']) || 0;
      const { total, body, rows } = listPage(offset, limit, short, maxAge ? { maxAge, saved: Number(req.headers['x-saved']) || 0 } : null);
      // A list cut from the memo as it was says so, and names the change it holds: the front never takes it for a read of the board as it is now.
      if (listBehind !== null) { res.heldChange = listBehind; res.setHeader('x-sum-stale', '1'); }
      if (short && light && checkDue(whole, offset, limit)) { try { light.reading(lightDiff(rows, JSON.parse(body))); } catch (e) { light.reading({ ok: false, detail: `the reading failed: ${String(e?.message ?? e).slice(0, 120)}` }); } }
      res.writeHead(200, { 'content-type': 'application/json', 'x-total-count': total });
      res.end(body);
    } },
    { method: 'GET', path: '/api/tickets/:id', handler: ({ params, req, res }) => {
      const port = /:(\d+)$/.exec(req.headers.host ?? '')?.[1];
      const t = db.ticket(params.id);
      if (!t) throw httpError(404, 'no ticket');
      // The front names the change of the newest save it passed on for this ticket (x-saved). A reader thread whose database view is still behind that save
      // never answers: its answer would carry an older change number than the save the window just made. The front asks the engine instead.
      const need = Number(req.headers['x-saved']) || 0;
      if (need && Number(db.meta('change') ?? 0) < need) throw httpError(503, 'this reader has not seen the save yet');
      const maxAge = Number(req.headers['x-held-ok']) || 0, ctx = placeCtx(maxAge ? { maxAge, saved: Number(req.headers['x-saved']) || 0 } : null), behind = placeStale;
      const lines = lineViews(t.id);
      // An outcome's lines each carry why nothing of them runs (src/filing-check.mjs); one that fails the check says "Not fully filed".
      const check = lines.length && ctx.isHead(t) ? filingOf(t) : null, why = new Map((check?.lines ?? []).map(l => [l.line, l.reason]));
      const filing = check && !check.ok ? { text: check.text, lines: check.atFault } : null;
      const row = placed([t], ctx)[0], looks = row.nextReview ? lineNextLooks(store, t) : new Map(); // a held outcome has no next review, so no line has a look
      json(res, 200, { ...row, lines: lines.map(l => { const r = why.get(l.line) ?? null; return { ...l, ...(t.job === 'review' && !CLOSED.has(t.stage) && { nextLook: looks.get(l.line)?.at ?? null, nextLookWhy: looks.get(l.line)?.reason ?? null }), reason: r?.code === WATCHING ? { ...r, text: watchingText(l, l.typedProof?.next) } : r }; }), ...(check && { filing }), entries: db.shownEntries(params.id).map(e => e.kind === 'question' && e.body ? { ...e, body: dressQuestion(db, params.id, e.body, port, e.body.preview ? previewNow(params.id, e.round) : null) } : e), runs: db.runsOf(params.id) }, behind ? { 'x-sum-stale': '1' } : {});
    } },
    // One line's typed proof (its number or key): GET reads it as typedView gives it; PUT saves { proof, by } through the one proof
    // writer, the filing check's faults first (400), and a loosening only from the owner (by "owner"; 403 owner_only from anyone else).
    // A save keeps every check-in and counts the line again at once from them, so a shorter window or an easier target can meet it.
    { method: 'GET', path: '/api/tickets/:id/lines/:line/proof', handler: ({ params, res }) => json(res, 200, proofLine(params)) },
    { method: 'PUT', path: '/api/tickets/:id/lines/:line/proof', handler: async ({ params, req, res }) => {
      const b = await body(req), { l } = lineOf(params);
      outcomeOnly(params.id);
      const by = editor(b);
      try { writeProofs(db, params.id, [{ line: l.line, proof: b.proof }], { ...writerRules(), by }); }
      catch (e) { if (e.faults) throw httpError(e.code === 'owner_only' ? 403 : 400, e.message, { code: e.code ?? 'proof_refused', details: e.faults }); throw e; }
      await proveLines(db, params.id);
      db.wake();
      // A command proof is read once after the answer, as a check-now press does (the press shows its number or its error on the line):
      // the save is answered as soon as it is stored, so a slow command never makes a stored save look failed. Only a command read on the
      // engine Mac is read here; any other says why it was not.
      const first = b.proof?.source?.type === 'command' ? (b.proof.readOn === ENGINE_MACHINE ? null : { ran: false, warning: `the command is read on ${b.proof.readOn}, so it was not run here` }) : undefined;
      let ran = first ?? undefined;
      if (first === null) {
        const l2 = lineOf(params).l;
        try {
          const opts = { paused: isPaused(), ctx: { slug: n => repos?.[n]?.github, ...proofCtx }, count: false, adapters: { tracker }, rules };
          const { press, joined } = openPress(db, params.id, l2, { held: false });
          if (!joined) readPress(db, press, { ...opts, limit: pressLimit });
          ran = { ran: true, pending: true, press: press.id };
        } catch (e) { ran = { ran: true, warning: `the first read was not started: ${String(e?.message ?? e).slice(0, 200)}` }; }
      }
      json(res, 200, { ...proofLine(params), ...(ran ? { firstRun: ran } : {}) });
    } },
    // The trial of a save: POST { proof, by } writes nothing and answers what PUT would: { ok, faults, loosens, restarts, kept,
    // dropped, view } (src/proof-trial.mjs). A refused draft is 200 with ok false; 409 for a line with no proof or a closed outcome.
    { method: 'POST', path: '/api/tickets/:id/lines/:line/proof/trial', handler: async ({ params, req, res }) => {
      const b = await body(req), { l } = lineOf(params), t = db.ticket(params.id), by = editor(b);
      outcomeOnly(params.id);
      if (!l.proof) throw httpError(409, `line ${l.line} has no proof to edit`, { code: 'no_proof' });
      if (t.intent !== 'open' || t.stage === 'done') throw httpError(409, `${t.id} is closed: its lines are closed`, { code: 'closed' });
      json(res, 200, await trialProof(db, params.id, l, { proof: b.proof, by }, { ...writerRules(), view: () => proofLine(params) }));
    } },
    // The owner takes a line's proof off: DELETE { by: "owner", reason, pick? }. The line keeps the reason (at most 200 characters), its
    // check-ins stay as history, no check is scheduled, and his recorded answer on a ticket under the line meets it unless `pick` is
    // false: then the outcome's whole review judges it once its tickets are done (src/proof-remove.mjs). 403 from a
    // build session or any `by` but the owner, 400 with no reason or one over 200 characters, 409 for no proof, a met line or a closed outcome.
    { method: 'DELETE', path: '/api/tickets/:id/lines/:line/proof', handler: async ({ params, req, res }) => {
      const c = await caller(req);
      if (c) throw httpError(403, `only the owner removes a proof: a build session may not (run ${c.run})`, { code: 'owner_only' });
      const b = await body(req), { l } = lineOf(params), t = db.ticket(params.id);
      if (CLOSED_STAGE.includes(t.stage)) throw httpError(409, `${t.id} is ${t.stage}: its lines are closed`);
      try { removeLineProof(db, params.id, l, { by: b.by, reason: b.reason, pick: b.pick }); }
      catch (e) { if (e.code) throw httpError({ owner_only: 403, no_reason: 400, reason_long: 400 }[e.code] ?? 409, e.message, { code: e.code }); throw e; }
      db.wake();
      json(res, 200, { line: l.line, proof: null, removed: db.lines(params.id).find(x => x.line === l.line).removed });
    } },
    // Many lines in one call: DELETE { by: "owner", lines: [{ line, reason, pick? }] }. Each line is taken or refused on its own:
    // 200 with `results: [{ line, taken, code?, why? }]`. A build session or any `by` but the owner is refused whole (403).
    { method: 'DELETE', path: '/api/tickets/:id/proofs', handler: async ({ params, req, res }) => {
      const c = await caller(req);
      if (c) throw httpError(403, `only the owner removes a proof: a build session may not (run ${c.run})`, { code: 'owner_only' });
      const b = await body(req), t = db.ticket(params.id);
      if (!t) throw httpError(404, 'no ticket');
      if (b.by !== 'owner') throw httpError(403, 'only the owner removes a proof', { code: 'owner_only' });
      if (!Array.isArray(b.lines) || !b.lines.length) throw httpError(400, 'lines is a list of { line, reason }');
      if (CLOSED_STAGE.includes(t.stage)) throw httpError(409, `${t.id} is ${t.stage}: its lines are closed`);
      const results = b.lines.map(x => {
        const key = x?.line;
        try {
          const { l } = lineOf({ id: params.id, line: String(key) });
          removeLineProof(db, params.id, l, { by: b.by, reason: x.reason, pick: x.pick });
          return { line: l.line, taken: true };
        } catch (e) { return { line: key, taken: false, code: e.code ?? (e.status === 404 ? 'no_line' : 'refused'), why: e.message }; }
      });
      db.wake();
      json(res, 200, { results });
    } },
    // The owner marks one line met by hand: POST { reason } stores it met as a waived line (the record a review's waiver uses: `settled`),
    // with who, when and why. The proof, its target, hold and source stay as they were. A build session, or any `by` but the owner, is
    // refused (403); a reason is required (400); a closed outcome or a line already met answers 409.
    { method: 'POST', path: '/api/tickets/:id/lines/:line/met', handler: async ({ params, req, res }) => {
      const c = await caller(req);
      if (c) throw httpError(403, `only the owner marks a line met by hand: a build session may not (run ${c.run})`, { code: 'owner_only' });
      const b = await body(req), { l } = lineOf(params), t = db.ticket(params.id);
      if (b.by !== 'owner') throw httpError(403, 'only the owner marks a line met by hand: send by "owner"', { code: 'owner_only' });
      if (typeof b.reason !== 'string' || !b.reason.trim()) throw httpError(400, 'reason is required: why the owner marks this line met', { code: 'no_reason' });
      if (CLOSED_STAGE.includes(t.stage)) throw httpError(409, `${t.id} is ${t.stage}: its lines are closed`);
      if (l.state === 'met') throw httpError(409, `line ${l.line} is already met`);
      const reason = b.reason.trim(), at = db.now();
      db.judgeLines(params.id, 'owner', [{ line: l.line, state: 'met', value: 'waived', evidence: `Marked met by the owner at ${clock(at, { day: true, now: at })}: ${reason}`, settled: { kind: 'waived', ticket: params.id, round: null, by: 'owner', at, reason }, at }]);
      db.wake();
      json(res, 200, { line: l.line, state: 'met', settled: db.lines(params.id).find(x => x.line === l.line).settled });
    } },
    // The owner's check of one proof now (src/proof-read.mjs checkNow, owner 2026-12-22). The press is stored (src/check-presses.mjs) and
    // answered at once with 202 { read: 'code' | 'queued', press, joined, proof }, for code reads and agent reads; the read then runs in the
    // background and its press ends with a value or unread with its reason. 409 for no proof, met, locked, held, a closed outcome, or a run read
    // while the engine starts nothing (isPaused: the owner's pause, the capacity wait or the guard). A second press on a line whose press
    // has not ended joins it and starts no second read. The front process adds `x-front-at`, the time it got the request.
    // With { count: true } the reading counts as a scheduled one does (it can meet the target, a bad one resets a held count) and moves no
    // schedule; only the owner asks for it (a build session is refused, 403).
    { method: 'POST', path: '/api/tickets/:id/lines/:line/check', handler: async ({ params, req, res }) => {
      const b = await body(req);
      if (b.count !== undefined && typeof b.count !== 'boolean') throw httpError(400, 'count is true or false');
      if (b.count) await ownerOnly(req, 'asks for a check that counts');
      const { l } = lineOf(params), count = b.count === true, paused = isPaused();
      const opts = { paused, ctx: { slug: n => repos?.[n]?.github, ...proofCtx }, count, adapters: { tracker }, rules };
      const plan = checkPlan(db, params.id, l, opts), frontAt = Number(req.headers['x-front-at']);
      const { press, joined } = openPress(db, params.id, l, { count, held: !!paused || plan.scheduled === true, frontAt: Number.isFinite(frontAt) && frontAt > 0 ? frontAt : null });
      if (!joined) {
        if (plan.read === 'code') readPress(db, press, { ...opts, limit: pressLimit });
        // While the engine is paused no agent reads: the press ends at once as unread, with the reason, and counts for nothing.
        else if (plan.paused && !plan.scheduled) endCheckPress(db, press.id, { kind: 'unread', reason: /owner/i.test(plan.paused) ? 'the owner paused the engine, so no agent reads this proof' : `the engine is paused (${plan.paused}), so no agent reads this proof`, uncounted: true });
        else { markQueued(db, press.id); if (!plan.scheduled) await checkNow(db, params.id, l, opts); }
      }
      answered(db, press.id);
      json(res, 202, { read: plan.read, press: press.id, joined, proof: proofLine(params) }, { 'x-press': press.id });
    } },
    // The front process tells the engine when it sent a press's answer, and stores the check request it cut or refused as a lost press.
    { method: 'PUT', path: '/api/check-presses/:id/sent', handler: async ({ params, req, res }) => {
      await ownerOnly(req, 'stores a press time');
      const b = await body(req);
      if (!frontSent(db, params.id, Number(b.at))) throw httpError(404, 'no such press');
      json(res, 200, { ok: true });
    } },
    { method: 'POST', path: '/api/check-presses/lost', handler: async ({ req, res }) => {
      await ownerOnly(req, 'stores a lost press');
      const b = await body(req);
      if (typeof b.outcome !== 'string' || !Number.isInteger(b.line)) throw httpError(400, 'a lost press names its outcome and line');
      json(res, 200, { press: lostPress(db, b) });
    } },
    // The ticket a chat proposes, filed under this proof's line through the one ticket door (POST /api/filing): { ticket: { title, repo, body,
    // done[] } }. The line is this one, never the proposal's. Owner only. The door's own faults come back as 422 with their words.
    { method: 'POST', path: '/api/tickets/:id/lines/:line/file', handler: async ({ params, req, res }) => {
      await ownerOnly(req, 'files a ticket from a chat');
      const b = await body(req), { l } = lineOf(params), t = db.ticket(params.id), x = b.ticket;
      if (!x || typeof x !== 'object' || Array.isArray(x) || typeof x.title !== 'string' || !x.title.trim()) throw httpError(400, 'ticket is { title, repo, body, done }: give the title of the ticket to file');
      if (CLOSED_STAGE.includes(t.stage)) throw httpError(409, `${t.id} is ${t.stage}: its lines are closed`);
      const title = x.title.trim();
      if (db.children(params.id).some(c => c.line === l.line && c.title.startsWith(title))) throw httpError(409, `a ticket titled "${title}" is already filed under line ${l.line}`);
      const key = `proof-${createHash('sha256').update(`${params.id}\n${l.line}\n${title}`).digest('hex').slice(0, 12)}`;
      const r = await door({ key, into: params.id, tickets: [{ key: 'ticket', ...x, line: l.line }] });
      if (r.status === 'refused') throw httpError(422, r.faults.map(f => f.text ?? String(f)).join('; ') || 'the ticket door refused the ticket');
      json(res, r.status === 'partial' ? 502 : 200, { ok: r.status === 'filed', status: r.status, receipt: r.receipt });
    } },
    // An outcome's done report, its repositories marked private or not from GitHub (an hour's cache), its impact measures read live from npm, GitHub, the run log and the engine's tickets on every call (no cache),
    // and its Work counts and building time read from the board, so a report saved before them shows them too.
    // With ?preview=1 it is the preview of an outcome still open (POST /api/tickets/:id/report?preview=1), read the same way and never saved as the report.
    { method: 'GET', path: '/api/reports/:outcome', handler: async ({ params, url, res }) => {
      const kept = url.searchParams.get('preview') ? db.kv(`${PREVIEW}${params.outcome}`) : null;
      const r = url.searchParams.get('preview') ? (kept ? JSON.parse(kept) : null) : db.report(params.outcome);
      if (!r) throw httpError(404, url.searchParams.get('preview') ? 'no preview' : 'no report');
      const t = db.ticket(params.outcome);
      if (r.repos) r.repos = await markPrivate(r.repos, { repos, githubFor, seen: visibilities });
      json(res, 200, await readImpact(t ? { ...r, ...boardFacts(db, t, r) } : r, { readers: impactReaders ?? liveReaders({ db, commands: reportCommands }) }));
    } },
    // The typed proof of each Done-when line of a ticket, in line order, each as GET /api/tickets/:id/lines/:line/proof gives it.
    { method: 'GET', path: '/api/tickets/:id/proofs', handler: ({ params, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      json(res, 200, { ticket: params.id, lines: lineViews(params.id).map(v => ({ line: v.line, key: v.key ?? null, ...(v.typedProof ?? { proof: null }) })) });
    } },
    { method: 'GET', path: '/api/tickets/:id/why', handler: ({ params, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const why = explainer(db, L, { paused: isPaused(), seat, remote: facts().remote ?? null })(db.ticket(params.id));
      json(res, 200, { ticket: params.id, why, explain: why });
    } },
    { method: 'POST', path: '/api/tickets/:id/notes', handler: async ({ params, req, res }) => {
      await ownerOnly(req, 'adds a note');
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const b = await body(req);
      if (typeof b.text !== 'string' || !b.text.trim()) throw httpError(400, 'text is required');
      const key = `ui:${typeof b.key === 'string' && b.key ? b.key : `note:${randomUUID()}`}`;
      // A note with a spot is kept at once as an instruction with the cut picture: it answers nothing, and the build reads it at its next step.
      if (b.spot !== undefined) { const kept = keepSpot(db, params.id, { key, text: b.text }, b.spot); return json(res, kept.added ? 201 : 200, kept); }
      const added = db.addEvent({ key, source: 'ui', type: 'note', ticket: params.id, payload: { text: b.text } });
      json(res, added ? 201 : 200, { key, added });
    } },
    // A file the person adds in the app (the answer box, the goal box): its own bytes, its type in content-type, its name in ?name=.
    // It goes to the ticket in the tracker and reaches the agent of the ticket's next run (src/attachments.mjs).
    { method: 'POST', path: '/api/tickets/:id/attachments', handler: async ({ params, url, req, res }) => {
      const t = db.ticket(params.id);
      if (!t) throw httpError(404, 'no ticket');
      const name = url.searchParams.get('name');
      if (!name?.trim()) throw httpError(400, 'name is required');
      const data = await readBytes(req, ATTACH_BYTES);
      const made = await attachFile(db, tracker, t, { name, type: req.headers['content-type'], data });
      // A record posted on a ticket wakes its report-landed proofs (src/proof-schedule.mjs).
      db.addEvent({ key: `attachment:${t.id}:${db.now()}`, source: 'engine', type: 'report.landed', ticket: t.id }, { handled: true });
      json(res, 201, made);
    } },
    { method: 'PUT', path: '/api/tickets/:id/line', handler: async ({ params, req, res }) => {
      const b = await body(req);
      const line = b.line, lineList = Array.isArray(line) ? line : line === null ? [] : [line];
      if (line !== null && !(lineList.length > 0 && lineList.every(n => Number.isInteger(n) && n >= 1))) throw httpError(400, 'line must be a whole number from 1, a list of them, or null');
      const t = db.ticket(params.id);
      if (!t) { db.setPendingLine(params.id, line); return json(res, 202, { pending: true }); }
      db.setLine(t.id, line);
      db.wake();
      json(res, 200, placed([db.ticket(t.id)])[0]);
    } },
    // Put a stop sign on an outcome or take it off. The sign is the outcome's Backlog state in its tracker: on moves it to Backlog;
    // off moves it to In Progress when any ticket under it has a run or is Done, else to To Do. Nothing about the old state is
    // stored. Its open question closes and its waiting run is withdrawn, as a move to Backlog by hand does.
    { method: 'PUT', path: '/api/tickets/:id/sign', handler: async ({ params, req, res }) => {
      const b = await body(req);
      if (typeof b.signed !== 'boolean') throw httpError(400, 'signed must be true or false');
      const t = db.ticket(params.id);
      if (!t) throw httpError(404, 'no ticket');
      if (!headTest()(t) && !db.children(t.id).length) throw httpError(400, 'a stop sign goes on an outcome only', { code: 'not_outcome' });
      const started = under(t.id).slice(1).some(id => db.ticket(id)?.stage === 'done' || db.runsOf(id).length > 0);
      const [state, intent] = b.signed ? ['Backlog', 'held'] : [started ? 'In Progress' : 'Todo', 'open'];
      // The sign is saved here first and confirmed at once; the tracker write is board work and never holds the confirmation past SAVE_WAIT_MS.
      // A tracker that refuses puts the old sign back, whether it answers inside the wait or after it.
      const before = { id: t.id, source: t.source, intent: t.intent, signed: t.signed ?? false };
      db.upsertTicket({ id: t.id, source: t.source, intent, signed: b.signed });
      if (tracker?.moveTo && tracked(t, tracker.name)) {
        const write = writeStatus({ db, tracker, id: t.id, status: state, cause: 'sign' }).then(took => { if (!took) throw new Error(`the tracker has no ${state} state for ${t.id}`); });
        const undo = e => { db.upsertTicket(before); db.wake(); return e; };
        const first = await Promise.race([write.then(() => null, e => ({ e })), new Promise(r => setTimeout(() => r(false), SAVE_WAIT_MS).unref())]);
        if (first === false) write.catch(e => { undo(e); log(`sign of ${t.id} was refused by the tracker and put back: ${String(e.message ?? e).slice(0, 160)}`); });
        else if (first) { undo(first.e); throw httpError(502, `the tracker did not take it: ${String(first.e.message ?? first.e).slice(0, 160)}`); }
      }
      settleUnneeded(db, [t.id]);
      db.wake();
      json(res, 200, placed([db.ticket(t.id)])[0]);
    } },
    // Put blockers on a ticket or take them off, from the graph: { add: [ids], remove: [ids] }. The tracker that owns the ticket writes
    // the relation (a repeat changes nothing); a block that would make a cycle is refused.
    { method: 'PUT', path: '/api/tickets/:id/blockers', handler: async ({ params, req, res }) => {
      const b = await body(req), add = b.add ?? [], remove = b.remove ?? [];
      if (![add, remove].every(l => Array.isArray(l) && l.every(x => typeof x === 'string'))) throw httpError(400, 'add and remove are lists of ticket ids');
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      if (!tracker) throw httpError(501, 'this engine has no tracker to write blocks to');
      const t = await setBlockers(db, tracker, params.id, { add, remove }, rules.filing?.alarms?.under ?? null, { waitMs: SAVE_WAIT_MS, log });
      db.wake();
      json(res, 200, placed([t])[0]);
    } },
    // Take back a finished ticket whose audit findings never went to the owner: it opens its pick question and waits for the answer.
    // The findings are read from the ticket's last run; a repeat changes nothing. 200 { added, round?, run?, findings? | reason }.
    { method: 'POST', path: '/api/tickets/:id/picks', handler: async ({ params, req, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const b = await body(req);
      if (b.result !== undefined && typeof b.result !== 'string') throw httpError(400, 'result is the text of the findings');
      if (b.findings !== undefined && !(Array.isArray(b.findings) && b.findings.every(f => f && typeof f.key === 'string' && typeof f.problem === 'string'))) throw httpError(400, 'findings is a list of { key, title, problem, evidence }');
      const r = await reopenForPicks(db, params.id, { result: b.result ?? null, findings: b.findings ?? null, adapters: filingDoor });
      json(res, r.added ? 201 : 200, r);
    } },
    // Set up npm on the quiet row: the package is no longer put off, its setup runs, and each ticket that ended for it opens again (src/npm-setup.mjs).
    { method: 'POST', path: '/api/npm-setup/start', handler: async ({ req, res }) => {
      await ownerOnly(req, 'starts an npm setup');
      const b = await body(req), pkg = typeof b.package === 'string' ? b.package.trim() : '';
      if (!pkg) throw httpError(400, 'package is the name on npm');
      if (!isOff(db, pkg) && !askedOf(db, pkg).some(x => x.state === 'ended')) throw httpError(404, 'that package is not put off');
      json(res, 200, { package: pkg, opened: await startSetup(db, pkg, { adapters: filingDoor, fields: b.fields ?? null }) });
    } },
    // What the owner put off with Not now: the thing, his choice, the date, the ticket and the button that starts it (src/not-now.mjs).
    { method: 'GET', path: '/api/not-now', handler: ({ res }) => json(res, 200, listOff(db)) },
    // Start an entry of the list: it is cleared, the question is asked again on its ticket, and a ticket that ended for it opens again.
    // An npm setup entry starts its setup instead. 200 { key, opened, round? }; 400 without a key; 404 when it is not put off.
    { method: 'POST', path: '/api/not-now/start', handler: async ({ req, res }) => {
      await ownerOnly(req, 'starts a thing put off');
      const b = await body(req), key = typeof b.key === 'string' ? b.key.trim() : '';
      if (!key) throw httpError(400, 'key is the key of an entry of the list');
      if (key.startsWith('npm:')) {
        if (!listOff(db).some(x => x.key === key)) throw httpError(404, 'that is not put off');
        json(res, 200, { key, opened: await startSetup(db, key.slice(4), { adapters: filingDoor }) });
        return;
      }
      const r = await startNotNow(db, key, { adapters: filingDoor });
      if (!r) throw httpError(404, 'that is not put off');
      let round = null;
      if (r.question?.text && r.ticket) {
        const before = db.entries(r.ticket, 'question').length;
        round = askQuestion(db, r.ticket, { classes: rules.classes, ...r.question });
        if (round > before) await postQuestion(db, r.ticket, round, { tracker }, { classes: rules.classes });
      }
      db.wake();
      json(res, 200, { key, opened: r.opened, ...(round ? { round } : {}) });
    } },
    // Run the setup steps of a package (src/npm-run.mjs): the owner's press on Set up npm, or on Try again after a step failed. It starts from the
    // first step not done. Only the owner presses it: a build session is refused. 202 { package, started }; 409 while one runs; 404 with no setup.
    { method: 'POST', path: '/api/npm-setup/run', handler: async ({ req, res }) => {
      await ownerOnly(req, 'starts an npm setup');
      const b = await body(req), pkg = typeof b.package === 'string' ? b.package.trim() : '';
      if (!pkg) throw httpError(400, 'package is the name on npm');
      if (!npmSetup) throw httpError(501, 'this engine has no npm setup');
      if (!npmRecords(db, pkg).length) throw httpError(404, 'no npm setup is recorded for that package');
      if (isActive(pkg)) throw httpError(409, 'a setup of that package runs now');
      advanceSteps(db, pkg, { state: 'running', failed: null });
      runSetup(db, pkg, npmSetup).catch(e => log(`npm setup of ${pkg}: ${e?.message}`));
      json(res, 202, { package: pkg, started: true });
    } },
    // The owner's press on the npm card of a ticket's open question: Set up npm, or Try again from the failed step. The package is the card's own.
    // The state shows on the question as body.npm (src/npm-setup.mjs showSetup). 202 { package, started }; 404 with no card; 409 while one runs.
    { method: 'POST', path: '/api/tickets/:id/npm', handler: async ({ params, req, res }) => {
      await ownerOnly(req, 'starts an npm setup');
      const q = db.openQuestion(params.id), pkg = q?.body?.npm?.package;
      if (!pkg) throw httpError(404, 'that ticket has no npm card open');
      if (!npmSetup) throw httpError(501, 'this engine has no npm setup');
      if (isActive(pkg)) throw httpError(409, 'a setup of that package runs now');
      if (!npmRecords(db, pkg).length) npmAnswered(db, params.id, q, SET_UP);
      if (['set-up', 'published'].includes(npmRecords(db, pkg).at(-1)?.state)) throw httpError(409, 'the setup of that package is done');
      advanceSteps(db, pkg, { state: 'running', failed: null });
      runSetup(db, pkg, npmSetup).catch(e => log(`npm setup of ${pkg}: ${e?.message}`));
      json(res, 202, { package: pkg, started: true });
    } },
    // Stop for the same card: the npm process ends and the finished steps stay.
    { method: 'POST', path: '/api/tickets/:id/npm/stop', handler: async ({ params, req, res }) => {
      await ownerOnly(req, 'stops an npm setup');
      const pkg = db.openQuestion(params.id)?.body?.npm?.package;
      if (!pkg) throw httpError(404, 'that ticket has no npm card open');
      json(res, 200, { package: pkg, stopped: stopSetup(pkg) });
    } },
    // Stop ends the running npm process and keeps the finished steps.
    { method: 'POST', path: '/api/npm-setup/stop', handler: async ({ req, res }) => {
      await ownerOnly(req, 'stops an npm setup');
      const b = await body(req), pkg = typeof b.package === 'string' ? b.package.trim() : '';
      if (!pkg) throw httpError(400, 'package is the name on npm');
      json(res, 200, { package: pkg, stopped: stopSetup(pkg) });
    } },
    // Run the commands of a question (src/command-run.mjs). GET gives what the card shows (its place, whether it runs, its fingerprint) and the run so far.
    // POST is the owner's press with the fingerprint the card showed: 202 { started } and the steps run one by one; 200 { busy } or { done } starts
    // nothing; 409 code card_changed with the new fingerprint when anything differs (the card is drawn again); 403 for a build session, the chat or the
    // supervisor (only the app's own press sends "by": "owner"). Stop ends the process and all it started; it also cancels a run that waits for its machine.
    { method: 'GET', path: '/api/tickets/:id/run', handler: ({ params, url, res }) => {
      needRun();
      const round = Number(url.searchParams.get('round'));
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const v = Number.isInteger(round) ? runView(db, params.id, round, commandRun) : null;
      if (!v) throw httpError(404, 'no question in that round');
      json(res, 200, v);
    } },
    { method: 'POST', path: '/api/tickets/:id/run', handler: async ({ params, req, res }) => {
      await ownerOnly(req, 'runs the commands of a question');
      needRun();
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const b = await body(req);
      if (!Number.isInteger(b.round)) throw httpError(400, 'round is the number of the question');
      let r;
      try { r = pressRun(db, { ticket: params.id, round: b.round, fingerprint: b.fingerprint, by: b.by, confirm: b.confirm === true }, commandRun); }
      catch (e) { if (e instanceof RunPressError) throw httpError(e.status, e.message, { code: e.code, details: e.extra }); throw e; }
      r.done?.catch(e => log(`run of ${params.id}: ${e?.message}`)).finally(() => db.wake());
      const { done: _done, ...shown } = r;
      json(res, r.started ? 202 : 200, shown);
    } },
    { method: 'POST', path: '/api/tickets/:id/run/stop', handler: async ({ params, req, res }) => {
      await ownerOnly(req, 'stops a run');
      needRun();
      const b = await body(req);
      if (!Number.isInteger(b.round)) throw httpError(400, 'round is the number of the question');
      json(res, 200, { round: b.round, stopped: stopCommandRun(db, params.id, b.round) });
    } },
    // A done ticket takes a restart only with a note that says what is missing. It stays done and one new linked ticket carries the note;
    // a done outcome opens again and reads it.
    { method: 'POST', path: '/api/tickets/:id/restart', handler: async ({ params, req, res }) => {
      const t = db.ticket(params.id);
      if (!t) throw httpError(404, 'no ticket');
      if (!['ready', 'running', 'waiting'].includes(t.stage)) {
        const b = t.stage === 'done' ? await body(req) : {}, note = typeof b.note === 'string' ? b.note.trim() : '';
        if (t.stage === 'done' && !note) throw httpError(409, 'a done ticket goes back to work with a note that says what is missing');
        if (!CLOSED_STAGE.includes(t.stage)) throw httpError(409, 'the ticket is not stopped');
        db.addEvent({ key: `restart:${t.id}:${db.now()}`, source: 'ui', type: 'restart', ticket: t.id, ...(note ? { payload: { note: note.slice(0, 4000) } } : {}) });
      }
      json(res, 200, placed([t])[0]);
    } },
    // Write the done report of a closed outcome again (src/report.mjs); the backfill uses it. An open outcome has none yet: 409.
    // With ?preview=1 an open outcome gets a preview of its report instead (GET /api/reports/:outcome?preview=1): no close, nothing saved as final.
    { method: 'POST', path: '/api/tickets/:id/report', handler: ({ params, url, res }) => {
      const t = db.ticket(params.id);
      if (!t) throw httpError(404, 'no ticket');
      if (url.searchParams.get('preview') && !CLOSED_STAGE.includes(t.stage)) {
        db.addEvent({ key: `report:${t.id}:${db.now()}`, source: 'ui', type: 'report', ticket: t.id, payload: { preview: true } });
        return json(res, 202, { ok: true, ticket: t.id, preview: true });
      }
      if (!CLOSED_STAGE.includes(t.stage)) throw httpError(409, `the ticket is ${t.stage}: only a closed outcome gets a report`);
      db.addEvent({ key: `report:${t.id}:${db.now()}`, source: 'ui', type: 'report', ticket: t.id });
      json(res, 202, { ok: true, ticket: t.id });
    } },
    // The pull request a ticket made and its checks, read from GitHub now: { pr, url, state, checks: [{ name, status, conclusion, url, started, completed }], ci }.
    // started and completed are GitHub's start and end of the check as ISO text, null when GitHub gives none.
    // ci: pass, fail, pending or none. A ticket with no pull request answers { pr: null }; no GitHub access answers 501.
    // The read never waits for GitHub: it sends the held answer (ci_stale when older than CI_FRESH_MS) and asks GitHub in the background. With nothing held it sends
    // { pr, ci: 'unknown', ci_stale: true, ci_filling: true } and the next read has the answer.
    { method: 'GET', path: '/api/tickets/:id/ci', handler: async ({ params, res }) => {
      const t = db.ticket(params.id);
      if (!t) throw httpError(404, 'no ticket');
      if (!githubFor && !facts().github) throw httpError(501, 'this engine has no GitHub access');
      let n = null, from = null;
      for (const row of db.runsOf(t.id).slice(-5).reverse()) {
        n = db.pr(row.id);
        if (n) { from = row.id; break; }
      }
      if (!n) return json(res, 200, { pr: null });
      // Answer from the held copy at once; GitHub is asked in the background, never inside this read.
      const had = ciKept.get(t.id)?.pr === n ? ciKept.get(t.id) : ciStored(t.id), age = had && had.pr === n ? Date.now() - had.at : Infinity;
      if (githubFor && age >= CI_FRESH_MS && !ciAsking.has(t.id)) {
        ciAsking.add(t.id);
        askCi(t, from, n).catch(() => {}).finally(() => ciAsking.delete(t.id));
      }
      if (had && had.pr === n) { const { at, ...held } = had; return json(res, 200, age < CI_FRESH_MS ? held : { ...held, ci_stale: true }); }
      return json(res, 200, { pr: n, url: null, state: null, merge: null, checks: [], ci: 'unknown', ci_stale: true, ci_filling: true });
    } },
    // The questions, each with its readable wording laid over the entry (question_views): state open, answered or all.
    { method: 'GET', path: '/api/questions', handler: ({ url, req, res }) => {
      const port = /:(\d+)$/.exec(req.headers.host ?? '')?.[1];
      const { limit, offset } = page(url, 100);
      const state = url.searchParams.get('state') ?? 'all';
      if (!['open', 'answered', 'all'].includes(state)) throw httpError(400, 'state must be open, answered or all');
      const ticket = url.searchParams.get('ticket');
      // 'open' is the kernel's definition (the current question of a ticket with no answer of its round); 'answered' has an answer of its round.
      const openIds = db.openQuestionIds();
      const from = `FROM entries q LEFT JOIN entries a ON a.ticket=q.ticket AND a.kind='answer' AND a.round=q.round
        WHERE q.kind='question'${state === 'open' ? ` AND a.key IS NULL AND q.ticket IN (${openIds.map(() => '?').join(',') || "''"}) AND q.round = (SELECT max(round) FROM entries WHERE ticket=q.ticket AND kind='question')` : state === 'answered' ? ' AND a.key IS NOT NULL' : ''}${ticket ? ' AND q.ticket=?' : ''}`;
      const args = [...(state === 'open' ? openIds : []), ...(ticket ? [ticket] : [])];
      const rows = db.raw.prepare(`SELECT q.ticket, q.round, q.body, q.at, a.body abody, a.at aat ${from} ORDER BY q.at, q.rowid LIMIT ? OFFSET ?`).all(...args, limit, offset)
        .map(r => ({ ticket: r.ticket, round: r.round, ...dressQuestion(db, r.ticket, JSON.parse(r.body), port), ...(db.questionView(r.ticket, r.round) ?? {}), at: r.at, holds: holdsOf(db, r.ticket, r.round, { live: r.abody == null }), answered: r.abody != null, answer: r.abody != null ? { ...JSON.parse(r.abody), at: r.aat } : null }));
      const extra = url.searchParams.get(PLANTED_FLAG) === '1' && !ticket && offset === 0 ? plantedQuestions(state) : []; // only a page with the planted flag sees them
      json(res, 200, [...rows, ...extra], { 'x-total-count': db.raw.prepare(`SELECT count(*) n ${from}`).get(...args).n + extra.length });
    } },
    // Write an open, unanswered question again in plain words, in place: { round, text, choices: [{ label, description? }] }, the same count
    // and order of choices (each still maps to its pick key). 409: answered, or not the open round. 400: another count, or no wording.
    { method: 'PUT', path: '/api/questions/:ticket', handler: async ({ params, req, res }) => {
      if (!db.ticket(params.ticket)) throw httpError(404, 'no ticket');
      const b = await body(req);
      try { json(res, 200, rewriteQuestion(db, params.ticket, b)); }
      catch (e) { if (e.status) throw httpError(e.status, e.message); throw e; }
    } },
    // The chat of a question: one for the ticket across its rounds. GET reads it, open or closed. POST sends the owner's message (or
    // sends a failed one again with { retry: id }) to a read-only reply agent; it records no answer and starts no round (src/question-chat.mjs).
    // A press on "Chat about this question": its start and its end, one record each (src/chat-presses.mjs). They change no work.
    { method: 'POST', path: '/api/chat-presses', handler: async ({ req, res }) => {
      try { json(res, 201, pressStart(db, await body(req))); } catch (e) { if (e instanceof PressError) throw httpError(e.status, e.message); throw e; }
    } },
    { method: 'POST', path: '/api/chat-presses/:id/end', handler: async ({ params, req, res }) => {
      try { json(res, 200, pressEnd(db, params.id, await body(req))); } catch (e) { if (e instanceof PressError) throw httpError(e.status, e.message); throw e; }
    } },
    { method: 'GET', path: '/api/questions/:ticket/chat', handler: ({ params, res }) => {
      if (isPlanted(params.ticket)) return json(res, 200, { ticket: params.ticket, open: params.ticket === PLANTED_OPEN, messages: [] }); // planted: no ticket, no model
      if (!db.ticket(params.ticket)) throw httpError(404, 'no ticket');
      try { json(res, 200, { ticket: params.ticket, open: !!db.openQuestion(params.ticket), messages: readChat(db, params.ticket) }); } catch (e) { console.error(chatErrorLine(params.ticket, null, e?.message)); throw e; }
    } },
    { method: 'POST', path: '/api/questions/:ticket/chat', handler: async ({ params, req, res, signal }) => {
      if (isPlanted(params.ticket)) throw httpError(409, 'a planted question takes no message');
      if (!db.ticket(params.ticket)) throw httpError(404, 'no ticket');
      const b = await body(req);
      const r = await sendChat(db, agent, params.ticket, { text: b.text, retry: typeof b.retry === 'string' ? b.retry : null, signal }).catch(e => { console.error(chatErrorLine(params.ticket, null, e?.message)); throw e; });
      if (r.status !== 200) return json(res, r.status, { error: r.error, ...(r.id ? { id: r.id, messages: readChat(db, params.ticket) } : {}) });
      json(res, 200, { ticket: params.ticket, messages: r.messages });
    } },
    // One chat for any object that has a contract (src/chat-kinds.mjs, src/chat-service.mjs). The contracts come from here, so the app holds no second list.
    { method: 'GET', path: '/api/chats/contracts', handler: ({ res }) => json(res, 200, kinds().map(publicContract)) },
    { method: 'GET', path: '/api/chats/:kind/:id', handler: ({ params, res }) => {
      const c = kindOf(params.kind);
      if (!c) throw httpError(404, `no chat for the kind ${params.kind}`);
      const state = c.closed(db, params.id);
      if (!state) throw httpError(404, `no such ${c.noun}`);
      json(res, 200, { kind: c.kind, id: params.id, open: !state.closed, ...(state.closed ? { closed: state.words } : {}), messages: readMessages(db, c.kind, params.id),
        acts: c.acts.map(a => ({ ...publicContract({ ...c, acts: [a] }).acts[0], ...(a.route ? { route: routeOf(c, db, params.id, a) } : {}) })) });
    } },
    // The reply streams as an AI SDK UI message stream (protocol v1). `{ text }` sends a message, `{ retry: id }` sends a failed one again.
    // A reply may propose an action of the contract as a tool call: the engine runs none, the owner presses it. A closed chat answers 409.
    { method: 'POST', path: '/api/chats/:kind/:id', handler: async ({ params, req, res, signal }) => {
      const b = await body(req);
      const p = prepareChat(db, agent, { kind: params.kind, id: params.id, text: b.text, files: b.files, retry: typeof b.retry === 'string' ? b.retry : null, signal, log, contractFile: chatContract });
      if (p.error) throw httpError(p.status, p.error, { ...(p.id ? { details: { id: p.id, text: p.text } } : {}) });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-vercel-ai-ui-message-stream': 'v1' });
      await p.run(c => { if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(c)}\n\n`); });
      if (!res.writableEnded) res.end('data: [DONE]\n\n');
    } },
    { method: 'POST', path: '/api/tickets/:id/answer', handler: async ({ params, req, res }) => {
      await ownerOnly(req, 'answers a question');
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const { round, choice = null, text = '', by, via, card, kept } = await body(req);
      const q = db.entries(params.id, 'question').find(e => e.round === round);
      if (!q) throw httpError(409, 'no question in that round');
      if (choice !== null && !q.body.choices?.some(c => (c.label ?? c) === choice)) throw httpError(400, 'choice is not one the question offers');
      if (typeof text !== 'string' || (choice === null && !text.trim())) throw httpError(400, 'a choice or text is required');
      // One event per round, whose answer the controller writes when it reads it: the same answer again is a replay, another is a 409, never dropped.
      const ev = { key: `ui:answer:${params.id}:${round}`, source: 'ui', type: 'answer', ticket: params.id, payload: { round, choice, text, ...(by === 'owner' ? { by } : {}), ...(via === 'command' ? { via } : {}), ...(typeof card === 'string' ? { card } : {}), ...(Array.isArray(kept) ? { kept: kept.filter(n => typeof n === 'string').slice(0, 50) } : {}) } };
      const a = db.entries(params.id, 'answer').find(e => e.round === round);
      const read = () => { for (const d of documentsOf(q.body)) markRead(db, params.id, d); }; // his answer is a read of what the question held (owner only: ownerOnly above)
      // A write the lock of a job holds is queued and confirmed at once (src/answer-save.mjs); the same round sent again meets the queued answer.
      const queued = answers_.waiting(ev.key);
      let stored = a?.body ?? queued ?? null;
      if (!stored) {
        let first = null;
        const landed = answers_.run(ev.key, ev.payload, () => { first = db.addEvent(ev) ? null : db.event(ev.key).payload; });
        if (!landed) { answers_.run(`${ev.key}:read`, null, read); return json(res, 201, { round, added: true, queued: true }); }
        if (!first) { answers_.run(`${ev.key}:read`, null, read); return json(res, 201, { round, added: true }); }
        stored = first;
      }
      const shown = { choice: stored.choice ?? null, text: stored.text ?? '' };
      if (shown.choice !== choice || shown.text !== text) throw httpError(409, 'the round already has a different answer', { code: 'answer_conflict', details: { round, answer: shown } });
      answers_.run(`${ev.key}:read`, null, read);
      json(res, 200, { round, added: false, answer: { ...shown, at: a?.at ?? (queued ? null : db.event(ev.key).at) } });
    } },
    // The app reports that the owner closed the card of a document after he opened its text: { round, name }. That version is read.
    { method: 'POST', path: '/api/tickets/:id/files/read', handler: async ({ params, req, res }) => {
      await ownerOnly(req, 'reads a file');
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const { round, name } = await body(req);
      const a = documentsOf(db.entries(params.id, 'question').find(e => e.round === round)?.body).find(d => d.name === name);
      if (!a) throw httpError(409, 'no such file in that round');
      json(res, 200, { name, version: a.version ?? null, added: markRead(db, params.id, a) });
    } },
    { method: 'GET', path: '/api/blobs/:hash', handler: ({ params, url, res }) => {
      const b = db.blob(params.hash);
      if (!b) throw httpError(404, 'no blob');
      // The bytes behind a hash never change. Only raster pictures show in the browser; any other type (svg, html) downloads, and
      // a sandbox CSP and nosniff stop its script from running on this origin, where the page's token is.
      // `?name=` names the saved file; a Markdown name also types it, since the same bytes may be stored already as plain text.
      const name = String(url.searchParams.get('name') ?? '').split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f"]/g, '').slice(0, 200);
      const stored = isDocument(name) ? DOCUMENT_TYPE : b.type;
      const type = stored === DOCUMENT_TYPE ? `${DOCUMENT_TYPE}; charset=utf-8` : stored;
      const inline = /^image\/(png|jpeg|gif|webp)$/.test(type);
      const file = name ? `; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}` : '';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox', ...(inline ? {} : { 'content-disposition': `attachment${file}` }) });
      res.end(b.data);
    } },
    // The address a question's page opens at, for someone who may open the engine (the token or the proxy's login passes before this runs).
    { method: 'GET', path: '/api/questions/:ticket/:round/page', handler: ({ params, req, res }) => {
      const q = db.entries(params.ticket, 'question').find(e => String(e.round) === params.round)?.body;
      if (!q?.page?.id) throw httpError(404, 'no page');
      const port = /:(\d+)$/.exec(req.headers.host ?? '')?.[1];
      json(res, 200, { title: q.page.title, entry: q.page.entry, files: q.page.count, bytes: q.page.bytes, url: pageUrl(q.page, port, pageName(db, params.ticket, q.page)) });
    } },
    // A press of Open page: the app calls it before it opens the browser. It writes the start record, checks the page with a real request for
    // its own host name (starting the page server when it is not listening, up to 10 seconds) and answers { ok, url } or { ok: false, reason }.
    { method: 'POST', path: '/api/questions/:ticket/:round/press', handler: async ({ params, req, res }) => {
      const b = await body(req);
      const port = Number(/:(\d+)$/.exec(req.headers.host ?? '')?.[1] ?? server.address()?.port) || undefined;
      json(res, 200, await startPress(db, { ticket: params.ticket, round: params.round, place: b.place, planted: b.planted === true, port, startServer: pageServer?.start, stopping: () => closing, answerMs: 300 }));
    } },
    // The routes the app calls (web/ctl/pagepress.js): the start with { round, url } and the end with { press, loaded }. The app does not say where it
    // was pressed, so the planted press leaves its place in the store; a press that gets a reason has no end call, so it is ended here.
    { method: 'POST', path: '/api/tickets/:id/page/press', handler: async ({ params, req, res }) => {
      const b = await body(req), planted = params.id === PLANTED_TICKET;
      const port = Number(/:(\d+)$/.exec(req.headers.host ?? '')?.[1] ?? server.address()?.port) || undefined;
      const r = await startPress(db, { ticket: params.id, round: b.round, place: b.place ?? (planted ? db.kv(PLACE_HINT) : null), planted, sent: b.url, port, startServer: pageServer?.start, stopping: () => closing, answerMs: 300 });
      if (!r.ok) endPress(db, r.press, { result: 'reason' });
      json(res, 200, r);
    } },
    { method: 'POST', path: '/api/tickets/:id/page/press/end', handler: async ({ params, req, res }) => {
      const b = await body(req), n = Number(b.press), cur = pressesOf(db).find(x => x.n === n && x.ticket === params.id);
      if (!cur) throw httpError(404, 'no such press');
      const p = endPress(db, n, b.loaded === true ? { result: 'loaded', title: b.title ?? cur.title, url: b.tabUrl ?? b.url ?? cur.sent ?? cur.url } : { result: 'failed' });
      json(res, 200, { press: p.n, result: p.result });
    } },
    // The press records as `questions check presses` reads them, from the live store: a machine with no copy of it (or an old one) reads the same number.
    // The count `questions check chat-opens` prints, from the live store: a machine that holds no live store (or a stale copy of it) reads it here.
    { method: 'GET', path: '/api/chat-opens', handler: ({ res }) => json(res, 200, (({ count, why }) => ({ count, why }))(chatOpens(db))) },
    { method: 'GET', path: '/api/presses', handler: ({ res }) => { closeLostPresses(db); json(res, 200, pressReport(db)); } },
    // The end of a press: loaded (the new tab showed the page's own title at the recorded address), reason (the app showed the reason) or failed.
    { method: 'POST', path: '/api/presses/:id/end', handler: async ({ params, req, res }) => {
      const b = await body(req), p = endPress(db, Number(params.id), { result: b.result, title: b.title, url: b.url });
      if (!p) throw httpError(404, 'no such press');
      json(res, 200, { press: p.n, result: p.result });
    } },
    // A preview of the question's site at its commit. POST starts it (a second start gives the running one), GET reads its state
    // (starting, ready with its address, failed with the last lines of its output), DELETE stops it and removes its worktree.
    { method: 'POST', path: '/api/questions/:ticket/:round/preview', handler: async ({ params, res }) => { const { round, commit } = previewOf(params); json(res, 200, await previews.start(params.ticket, round, commit)); } },
    { method: 'GET', path: '/api/questions/:ticket/:round/preview', handler: ({ params, res }) => {
      const { round } = previewOf(params);
      const v = previewNow(params.ticket, round);
      if (!v) throw httpError(404, 'no preview is running for this question');
      json(res, 200, v);
    } },
    { method: 'DELETE', path: '/api/questions/:ticket/:round/preview', handler: ({ params, res }) => { const { round } = previewOf(params); json(res, 200, previews.stop(params.ticket, round)); } },
    // The same start and stop as the app calls them: by the ticket, for the round in the body, or for the open question with none.
    ...[['POST', ({ ticket, round, commit }) => previews.start(ticket, round, commit)], ['DELETE', ({ ticket, round }) => previews.stop(ticket, round)]].map(([method, act]) => ({
      method, path: '/api/tickets/:id/preview', handler: async ({ params, req, res }) => {
        const b = await body(req), ticket = params.id;
        json(res, 200, await act({ ticket, ...previewOf({ ticket, round: b.round ?? db.openQuestion(ticket)?.round }) }));
      },
    })),
    { method: 'GET', path: '/api/runs', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 200);
      const { rows, total } = db.page('runs', { limit, offset });
      json(res, 200, rows, { 'x-total-count': total });
    } },
    { method: 'GET', path: '/api/runs/:id', handler: ({ params, res }) => {
      const r = record(params.id);
      if (!r) throw httpError(404, 'no run');
      json(res, 200, r);
    } },
    // Body { "cause": "pause" | "restart" | "order" | "heat" } (optional): the run ends withdrawn under it, with no stop. A caller that is a build
    // session must give one (400 otherwise); any other caller with none is a person, and `person` is stored with the action as an entry.
    { method: 'POST', path: '/api/runs/:id/cancel', handler: async ({ req, params, res }) => {
      const run = db.run(params.id);
      if (!run) throw httpError(404, 'no run');
      const sent = await body(req), cause = sent.cause ?? null;
      if (cause !== null && !CANCEL_CAUSES.includes(cause)) throw httpError(400, `cause must be one of ${CANCEL_CAUSES.join(', ')}`);
      const session = await caller(req).catch(() => null);
      if (session && cause === null) throw httpError(400, `a build session's cancel names its cause: one of ${CANCEL_CAUSES.join(', ')}`);
      if (![...OPEN_RUN, 'cancelled'].includes(run.state)) throw httpError(409, `run is ${run.state}`, { details: { state: run.state } });
      db.addEvent({ key: `cancel:${run.id}`, source: 'ui', type: 'cancel', ticket: run.ticket, payload: { run: run.id, cause, person: cause === null } });
      json(res, 200, record(run.id));
    } },
    // Settings > Statuses: each status of the connected tracker with what it means, the status each write moves a ticket to,
    // the saved overrides (`own`), and an ask for each write that two or more statuses fit (none picked: the push writes nothing
    // there until one is). PUT saves only the overrides and the tracker uses them at once, with no restart.
    // A job's GitHub write takes its turn here (adapters/agent/write-turn.mjs): the same limiter as the engine's own writes (src/pr-limit.mjs).
    { method: 'POST', path: '/api/limiter/turn', handler: async ({ req, res }) => {
      const { kind, key } = await body(req);
      if (!/^[\w.]+$/.test(String(kind)) || !key) throw httpError(400, 'kind and key are required');
      const held = writeLimiter(db).hold(String(kind), String(key), { paced: true });
      json(res, 200, held ? { go: false, at: held.retryAt, error: held.message } : { go: true });
    } },
    { method: 'POST', path: '/api/limiter/settle', handler: async ({ req, res }) => {
      const { kind, key, error } = await body(req);
      if (!/^[\w.]+$/.test(String(kind)) || !key) throw httpError(400, 'kind and key are required');
      const held = writeLimiter(db).settle(String(kind), String(key), error ? new Error(String(error)) : null);
      json(res, 200, { ok: true, ...(held && { at: held.retryAt }) });
    } },
    // A repository a job made public that a second audit found a leak in: the job made it private again; the owner is told by an alarm (src/spillproof.mjs).
    { method: 'POST', path: '/api/spillproof/found', handler: async ({ req, res }) => {
      const { slug, line } = await body(req);
      if (!/^[\w.-]+\/[\w.-]+$/.test(String(slug))) throw httpError(400, 'slug is required');
      db.alarm({ key: `spillproof:${slug}`, text: `${slug} was made public and Spillproof found a leak in it. It was made private again. ${String(line ?? '').slice(0, 300)} Remove the leak, then ask for the switch again.` });
      json(res, 200, { ok: true });
    } },
    // The times the window or the menu bar measures (src/window-times.mjs): { rows: [{ at, kind, ms, jobs?, ok, what }] }. The engine adds the jobs running now when a row has none.
    // Reads of a reader route the engine answered at 4 or more jobs, by route, since the engine started.
    { method: 'POST', path: '/api/window-times', handler: async ({ req, res }) => {
      if (!windowTimes) throw httpError(409, 'no folder for window times');
      const { rows } = await body(req);
      const jobs = db.runsIn('running').length, out = recordWindowTimes(windowTimes, rows, { jobs });
      // A window read of a reader route that the engine answered at 4 or more jobs is counted by route and raises an alarm, so it never stays silent.
      for (const r of Array.isArray(rows) ? rows : []) { const route = fallbackRoute(r); if (route && (r.jobs ?? jobs) >= FALLBACK_JOBS) { const n = fellBack.set(route, (fellBack.get(route) ?? 0) + 1).get(route); db.alarm({ key: `engine:read-fell-back:${route}`, text: `${n} reads of /api/${route} were answered by the engine, not the reader, at ${FALLBACK_JOBS} or more jobs (since the engine started). See GET /api/window-times for the rows.` }); } }
      json(res, 200, out);
    } },
    // Read the kept rows back: ?kind=save&minJobs=4 lists one kind at that many jobs or more; misses=<ms> keeps a failed row or one slower than that. The newest `limit` rows (200 by default, at most 1,000).
    { method: 'GET', path: '/api/window-times', handler: async ({ url, res }) => {
      if (!windowTimes) throw httpError(409, 'no folder for window times');
      const kind = url.searchParams.get('kind'), minJobs = Number(url.searchParams.get('minJobs') ?? 0), misses = url.searchParams.get('misses'), limit = Math.min(Number(url.searchParams.get('limit') ?? 200) || 200, 1000);
      if (kind && !WINDOW_KINDS.includes(kind)) throw httpError(400, `kind is one of ${WINDOW_KINDS.join(', ')}`);
      const rows = loadWindowTimes(windowTimes).filter(r => (!kind || r.kind === kind) && (r.jobs ?? 0) >= minJobs && (misses === null || !r.ok || r.ms > Number(misses)));
      json(res, 200, { rows: rows.slice(-limit), total: rows.length, fellBack: Object.fromEntries(fellBack), answeredBy: answeredBy(loadWindowTimes(windowTimes)), reader: (() => { try { return readerState(); } catch { return null; } })() });
    } },
    { method: 'GET', path: '/api/statuses', handler: async ({ res }) => json(res, 200, await statusesNow()) },
    { method: 'PUT', path: '/api/statuses', handler: async ({ req, res }) => {
      if (!tracker?.statuses) throw httpError(501, 'this tracker has no statuses to map');
      if (!configFile) throw httpError(409, 'no config file');
      tracker.setStates(saveStates(configFile, await body(req)));
      watcher.config();
      // The map is stored: the tracker's own read of its statuses never holds the save past SAVE_WAIT_MS ({ saved: true } stands for it).
      json(res, 200, await Promise.race([statusesNow(), new Promise(r => setTimeout(() => r({ tracker: tracker.name, saved: true }), SAVE_WAIT_MS).unref())]));
    } },
    { method: 'GET', path: '/api/lanes', handler: ({ res }) => json(res, 200, laneView()) },
    // The cells runs take when remote slots are on (src/place.mjs): each local and remote cell, free or with its run and step.
    { method: 'GET', path: '/api/cells', handler: async ({ res }) => {
      // A process with only the database (the front's reader thread) takes the remote and burst settings from the engine's record; it cannot
      // read the other machine's guard, so a read that needs it is refused and the engine answers it.
      const remote = agent?.remoteSlots ?? facts().remote ?? null, burst = agent?.burst ?? facts().burst ?? null;
      // The other machine's meter is the one the engine kept after its last pass (`remoteMeter` of the record): the reader never waits on it.
      const held = remote?.guard ? remoteHold(live ? await machine.remote?.().catch(() => null) : facts().remoteMeter ?? null, remote.guard, db.now()) : null;
      const view = cellView(db, { remote, total: L.total, side: L.side, burst, held });
      json(res, 200, { ...view, ...whyView(db, { view, explain: explainer(db, L, { paused: isPaused(), seat, remote }).explain, remote, heat: heatView().slots, seat: seat() }), heat: heatView() });
    } },
    // The number `outcome-factory slots check --unexplained` prints: what has no reason or two (src/slot-reasons.mjs). Worked out at the call.
    { method: 'GET', path: '/api/cells/unexplained', handler: async ({ res }) => {
      const remote = agent?.remoteSlots ?? null, held = remote?.guard ? remoteHold(await machine.remote?.().catch(() => null), remote.guard, db.now()) : null;
      const read = () => ({ view: cellView(db, { remote, total: L.total, side: L.side, burst: agent?.burst, held }), heat: heatView().slots });
      json(res, 200, { unexplained: checkUnexplained(db, { read, explain: explainer(db, L, { paused: isPaused(), seat, remote }).explain, remote }) });
    } },
    // The owner's cell limit for each remote source, set on its own: { remote, burst }, each a whole number of 0 or more, or null to
    // go back to the settings (remoteSlots.slots, burst.cells). It applies on the next tick, with no restart; a lower limit lets
    // running work finish. The burst limit is never above burst.maxCells.
    { method: 'PUT', path: '/api/cells/limits', handler: async ({ req, res }) => {
      if (!agent?.remoteSlots && inForce(db, countOf(farKey())) === null) throw httpError(409, 'remote slots are off'); // a count of 0 turns them off but they stay set
      const b = await body(req);
      let back = null; // sets the old limits again when a late look names a build session
      await fromApp(req, 'cell limits', b, () => back?.());
      for (const [k, v] of Object.entries(b ?? {})) {
        if (!limitedKeys().includes(k)) throw httpError(400, `unknown limit: ${k}`);
        if (k === cellsKey() && !agent.burst) throw httpError(409, 'there is no burst block');
        if (v !== null && !(Number.isInteger(v) && v >= 0)) throw httpError(400, `${k} must be a whole number of 0 or more, or null`);
        if (k === cellsKey() && v > agent.burst.maxCells) throw httpError(400, `burst is over maxCells (${agent.burst.maxCells})`);
      }
      if (Object.keys(b ?? {}).length) {
        const was = { [farKey()]: limitOf(db, farKey(), agent.remoteSlots?.slots ?? 0), [cellsKey()]: agent.burst ? limitOf(db, cellsKey(), agent.burst.cells) : null };
        const raw = { slots: L.total, lanes, pools, adapters: { agent: { ...(agent.remoteSlots && { remoteSlots: { ...agent.remoteSlots } }), ...(agent.burst && { burst: { ...agent.burst } }) } } };
        back = () => { const old = limits_.run(d => setCounts(d, configFile, Object.fromEntries(Object.keys(b).map(k => [countOf(k), was[k]])), 'app or API', { log, raw })); agent.setRemote?.(old.remoteSlots); syncEngine(); placeMemo = null; watcher.config(); };
        // A refused count throws here before any write is kept: the old limits stand. A lock held by a job keeps the writes and lands them later.
        const r = limits_.run(d => { const out = setCounts(d, configFile, Object.fromEntries(Object.entries(b).map(([k, v]) => [countOf(k), v])), 'app or API', { log, raw }); for (const k of Object.keys(b)) noteRunnerChange(d, { what: `${k} cell limit`, by: 'the API', from: was[k], to: out[countOf(k)] }, log); return out; });
        agent.setRemote?.(r.remoteSlots); syncEngine();
        placeMemo = lastList = null;
        watcher.config();
      }
      const far = agent.remoteSlots ?? null;
      // The limits are stored: the other machine's reading never holds the save past SAVE_WAIT_MS (the hold shows on the next read).
      const held = far?.guard ? remoteHold(await Promise.race([Promise.resolve(machine.remote?.()).catch(() => null), new Promise(r => setTimeout(() => r(null), SAVE_WAIT_MS).unref())]), far.guard, db.now()) : null;
      json(res, 200, { ...cellView(db, { remote: far, total: L.total, side: L.side, burst: agent.burst, held }), heat: heatView() });
    } },
    // The owner's off switch for a burst (`outcome-factory burst stop`): the open burst closes and every Railway cell stops now, each
    // stop confirmed with Railway (adapters/agent/railway.mjs stopNow). Answers { closed, cells: [{ id, gone }] }. No burst opens
    // until POST /api/burst/start.
    // The phone address (src/phone.mjs): Tailscale Serve on the owner's private network, never Funnel. A change writes the settings
    // (the proxy key is read at boot, so the engine restarts to take it) and is refused from a build session.
    { method: 'GET', path: '/api/phone', handler: async ({ res }) => { json(res, 200, await phoneCall(phone.status)); } },
    { method: 'POST', path: '/api/phone/on', handler: async ({ req, res }) => {
      const b = await body(req);
      await fromApp(req, 'phone address', b);
      const port = b.port ?? b.https;
      if (port != null && !Number.isInteger(port)) throw httpError(400, 'port must be a whole number');
      json(res, 200, await phoneCall(a => phone.on({ ...a, port: port ?? undefined })));
    } },
    { method: 'POST', path: '/api/phone/off', handler: async ({ req, res }) => {
      await fromApp(req, 'phone address', null);
      json(res, 200, await phoneCall(phone.off));
    } },
    // Alerts to the phone (src/push.mjs): web push with the engine's own keys. Only the people the phone address lets through reach these
    // (proxiedRefusal above). The private key never leaves the database; the page needs the public key to subscribe.
    { method: 'GET', path: '/api/push', handler: ({ res }) => json(res, 200, { key: push.keys(db).publicKey, subscriptions: push.subscriptions(db).length }) },
    { method: 'POST', path: '/api/push/subscriptions', handler: async ({ req, res }) => json(res, 200, { subscribed: true, subscriptions: push.subscribe(db, await body(req)) }) },
    { method: 'DELETE', path: '/api/push/subscriptions', handler: async ({ req, res }) => {
      const removed = push.unsubscribe(db, (await body(req)).endpoint);
      json(res, 200, { removed, subscriptions: push.subscriptions(db).length });
    } },
    { method: 'POST', path: '/api/push/test', handler: async ({ res }) => json(res, 200, await push.send(db, push.alertOf('test'), { fetch: pushFetch, subject: proxyOrigin ?? undefined })) },
    { method: 'POST', path: '/api/burst/stop', handler: async ({ res }) => {
      if (!agent?.burst) throw httpError(409, 'there is no burst block');
      json(res, 200, agent.cells?.stopNow ? await agent.cells.stopNow(db, 'by hand') : { closed: stopBurst(db, 'by hand'), cells: [] });
    } },
    // The owner starts a stopped burst again (`outcome-factory burst start`): the next tick opens one. Answers { started }, false
    // when the burst was not stopped.
    { method: 'POST', path: '/api/burst/start', handler: async ({ res }) => {
      if (!agent?.burst) throw httpError(409, 'there is no burst block');
      json(res, 200, { started: startBurst(db) });
    } },
    // What a draft outcome must find before it is filed (scripts/check-filing.mjs --draft): the repository keys of adapters.repos,
    // each work stream's values, the tracker's labels for the team (null: this tracker keeps no team labels), and the machines the
    // engine reads a proof source on (its own Mac, then filing.machines).
    { method: 'GET', path: '/api/filing', handler: async ({ url, res }) => {
      const team = url.searchParams.get('team') || undefined;
      let read = { team: team ?? null, labels: null };
      try { if (tracker?.labels) read = await tracker.labels(team); }
      catch (e) { throw httpError(502, `the tracker did not answer: ${String(e.message ?? e).slice(0, 160)}`); }
      json(res, 200, { ...read, repos: Object.keys(repos ?? {}), key: L.key, streams: listed(L.lanes, order).filter(l => !l.catchAll).map(l => ({ id: l.id, name: nameOf(l), values: [...(l.values ?? [])] })), machines: withEngine(rules.filing?.machines),
        open: openHeads() });
    } },
    // Is the outcome fully filed (src/filing-check.mjs)? Its faults and notes, judged on the board as the scheduler places it now.
    { method: 'GET', path: '/api/filing/check/:outcome', handler: async ({ params, res }) => {
      const t = db.ticket(params.outcome);
      if (!t) throw httpError(404, 'no outcome');
      let read = { team: t.team ?? null, labels: null };
      try { if (tracker?.labels) read = await tracker.labels(t.team ?? undefined); }
      catch (e) { throw httpError(502, `the tracker did not answer: ${String(e.message ?? e).slice(0, 160)}`); }
      json(res, 200, filingOf(t, read));
    } },
    // The one ticket door (src/filing-door.mjs): a whole filing plan, checked as it would be filed before any write, then filed
    // through fileChild, all of it, with a receipt. 422: the check's faults, nothing written. 502: the tracker failed part way; the
    // same plan sent again finishes it.
    { method: 'POST', path: '/api/filing', handler: async ({ req, res }) => {
      const plan = await body(req);
      // A session's plan: no run of the engine sent it (an agent of a run, or a job that files the plan of one, src/remote-door.mjs).
      const run = await noBuildFiles(req);
      const r = await door(plan, { session: !run && !req.headers['x-of-engine-plan'] });
      json(res, r.status === 'refused' ? 422 : r.status === 'partial' ? 502 : 200, { ok: r.status === 'filed', status: r.status, faults: r.faults, notes: r.notes, receipt: r.receipt });
    } },
    { method: 'PUT', path: '/api/lanes', handler: async ({ req, res }) => {
      if (!configFile) throw httpError(409, 'no config file');
      const b = await body(req);
      await fromApp(req, 'lanes', null);
      L = saveLanes(configFile, b);
      watcher.config();
      json(res, 200, laneView());
    } },
    // The order the app lists the work streams in and they start work in: every lane id once. It writes laneOrder alone, so every
    // lane field stays.
    { method: 'PUT', path: '/api/lanes/order', handler: async ({ req, res }) => {
      if (!configFile) throw httpError(409, 'no config file');
      const ids = await body(req);
      // A refused save names why and carries the stored order, which the window shows in place of its own (as a layout refusal does).
      try { order = saveLaneOrder(configFile, ids); } catch (e) {
        if (e?.status === 400) throw httpError(400, e.message, { code: 'lane_order_refused', details: { problems: e.details ?? [e.message], order: listed(L.lanes, order).map(l => l.id) } });
        throw e;
      }
      L = { ...L, lanes: ranked(L.lanes, order) }; // the forecast reads it now; the config reload brings it to the scheduler
      watcher.config();
      json(res, 200, laneView());
    } },
    { method: 'POST', path: '/api/lanes/:id', handler: async ({ params, req, res }) => {
      const { mode, slots, name } = await body(req);
      if (mode === undefined && slots === undefined && name === undefined) throw httpError(400, 'send mode, slots, name or any of them');
      if (mode !== undefined && !MODES.includes(mode)) throw httpError(400, `mode must be one of ${MODES.join(', ')}`);
      if (slots !== undefined) await fromApp(req, `lane slots of ${params.id}`, slots);
      const lane = [...L.lanes, ...L.pools].find(l => l.id === params.id);
      if (!lane) throw httpError(404, 'no lane or pool');
      if (!saveFile) throw httpError(409, 'no config file');
      // The config reload brings the same to the scheduler; the answer shows it now.
      if (name !== undefined && !L.lanes.some(l => l.id === params.id)) throw httpError(400, 'only a work stream has a name, not a pool');
      if (name !== undefined) { const set = setLaneName(saveFile, params.id, name); L.lanes.find(l => l.id === params.id).name = set ?? undefined; }
      if (slots !== undefined) L = setLaneSlots(saveFile, params.id, slots);
      if (mode !== undefined) [...L.lanes, ...L.pools].find(l => l.id === params.id).mode = setLaneMode(saveFile, params.id, mode).mode;
      // The answer reads the counts of the board as the memo holds them (a save changes no run), before the memo is dropped: a board built for the
      // answer held the save behind 150 to 330 ms of work on 6,400 tickets, and longer behind a pass.
      const view = laneView();
      placeMemo = lastList = null; // the mode is changed in place, so the memo's layout key does not see it
      watcher.config();
      json(res, 200, view);
    } },
    // order is the stored sort key, not the position that reads show.
    { method: 'PUT', path: '/api/outcomes/:id/place', handler: async ({ params, req, res }) => {
      const { order } = await body(req);
      if (!Number.isInteger(order)) throw httpError(400, 'order must be a whole number');
      if (order < 0 || order > 9999) throw httpError(400, 'order must be 0 to 9999');
      // The save reads the board as it stands (a kept board is enough: the lane never moves with the order) and builds no board after the
      // write: a rebuild of 6,400 tickets on the engine's one thread held the answer for seconds behind a pass. The position is worked
      // out from the lane's outcomes with the new order in place of the old one.
      const ctx = placeMemo?.ctx ?? placeCtx();
      const key = outcomeKeyOf(params.id, ctx);
      if (key === null || !db.placeOutcome(key, { order })) throw httpError(404, 'no outcome');
      db.wake();
      const at = ctx.B.place.get(key), mine = db.outcome(key);
      const rank = (a, b) => a.order - b.order || a.created - b.created || a.id.localeCompare(b.id);
      const self = { ...at, order: mine?.order ?? order, created: mine?.created ?? at?.created ?? 0 };
      let pos = 0;
      if (at) for (const p of ctx.B.place.values()) if (p.id !== key && p.lane === at.lane && rank(p, self) < 0) pos++;
      json(res, 200, { id: key, lane: at?.lane ?? null, order: at ? pos : 0 });
    } },
    // A work stream graph's display layout (src/layout.mjs): read whole, written one card, frame or note at a time. A write that breaks a
    // frame rule is 409 layout_refused, carrying the stored layout for the client to load.
    { method: 'GET', path: '/api/streams/:id/layout', handler: ({ params, res }) => json(res, 200, { stream: streamOf(params.id), ...layouts.read(params.id) }) },
    { method: 'PUT', path: '/api/streams/:id/layout/:kind/:item', handler: async ({ params, req, res }) => {
      const item = await body(req);
      json(res, 200, writeLayout(params, item));
    } },
    // The front process confirmed a layout save on a reader thread's connection: this tells the engine, which sends `layout` on its stream.
    // The front process confirmed a settings save on a reader thread's connection: this tells the engine, which takes the pause from the file and sends its events.
    { method: 'POST', path: '/api/config-saved', handler: async ({ req, res }) => {
      await ownerOnly(req, 'tells a settings save');
      if (!configFile) throw httpError(409, 'no config file');
      onSettings(settings(configFile));
      syncEngine();
      watcher.config();
      json(res, 200, { ok: true });
    } },
    { method: 'POST', path: '/api/streams/:id/layout-saved', handler: async ({ params, req, res }) => {
      await ownerOnly(req, 'tells a layout save');
      watcher.layout(streamOf(params.id));
      json(res, 200, { ok: true });
    } },
    { method: 'DELETE', path: '/api/streams/:id/layout/:kind/:item', handler: ({ params, res }) => json(res, 200, writeLayout(params, null)) },
    // The Chat tab of an outcome as an AI SDK UI message stream (protocol v1): a fresh agent session with the outcome's read context. It
    // answers, and it may file one ticket or one outcome under this outcome (src/chat.mjs); it has no other write.
    { method: 'POST', path: '/api/outcomes/:id/chat', handler: async ({ params, req, res, signal }) => {
      const t = db.ticket(params.id);
      if (!t || !(db.outcome(t.id) || headTest()(t))) throw httpError(404, 'no outcome');
      const b = await body(req);
      const msgs = Array.isArray(b.messages) ? b.messages : [];
      if (!msgs.some(m => m?.role === 'user')) throw httpError(400, 'a user message is required');
      if (!agent?.complete) return fail(res, httpError(501, 'no agent configured'));
      const out = await chat(agent, db, { outcome: t.id, messages: msgs }, { filing: { file: door, repos: Object.keys(repos ?? {}) }, signal });
      signal.throwIfAborted();
      if (out.some(c => c.type === 'tool-output-available')) db.wake();
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-vercel-ai-ui-message-stream': 'v1' });
      for (const c of out) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end('data: [DONE]\n\n');
    } },
    { method: 'GET', path: '/api/next', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 1000);
      // The memo's start plan, the one its reasons explain: the windows that read after one change share it (its key holds the pause).
      const ctx = placeCtx();
      const all = (ctx.next ??= (isPaused() ? [] : ctx.why.picks()).map(x => ({ ticket: x.ticket.id, lane: x.lane })));
      json(res, 200, all.slice(offset, offset + limit), { 'x-total-count': all.length });
    } },
    { method: 'GET', path: '/api/stats', handler: ({ res }) => json(res, 200, stats()) },
    // What each proof line that is not met waits on (src/waiting.mjs): the rows the proof check kept, and a row for a work stream that is
    // off, worked out here. The board is read only when a work stream is off.
    { method: 'GET', path: '/api/waiting', handler: ({ res }) => {
      const off = [...L.lanes, ...L.pools].filter(l => modeOf(l) !== 'live' || l.slots === 0);
      let B;
      json(res, 200, waitingView(db, off.length ? { off: t => { B ??= placeCtx().B; const at = B.route(t) ?? t.lane ?? null, l = off.find(x => x.id === at); return l ? nameOf(l).replace(/^\d+\.\s*/, '') : null; } } : {}));
    } },
    // Try again on a refused call (src/refused-call.mjs guarded): the refusal is forgotten, so the next pass calls once.
    { method: 'POST', path: '/api/alarms/:key/retry', handler: ({ params, res }) => {
      if (!retryRefused(db, params.key)) throw httpError(404, 'no refused alarm with that key');
      json(res, 200, { key: params.key, retry: true });
    } },
    // Every throughput figure the Home page shows, in one small read (src/throughput.mjs). The plan is kept with the board memo; the
    // units and credit ahead are read each time from the meters' own cache. The stream's `throughput` message says when it changed.
    { method: 'GET', path: '/api/throughput', handler: async ({ res }) => json(res, 200, await throughputNow()) },
    { method: 'GET', path: '/api/meters', handler: async ({ res }) => {
      if (live) publish({ meters: await machine.read() });
      json(res, 200, facts().meters ?? {});
    } },
    { method: 'GET', path: '/api/stream', handler: ({ req, res, url }) => {
      const last = req.headers['last-event-id'] || url.searchParams.get('since') || null;
      if (last !== null && (!/^\d+$/.test(last))) throw httpError(400, 'Last-Event-ID and since must be a change number, 0 or more');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      watcher.add(res, last === null ? null : Number(last));
    } },
    { method: 'POST', path: '/api/goals', handler: async ({ req, res }) => {
      const b = await body(req);
      await noBuildFiles(req);
      const hk = req.headers['idempotency-key'];
      const ck = typeof b.key === 'string' && b.key ? b.key : typeof hk === 'string' && hk ? hk : null;
      const evKey = ck ? `goal:key:${ck}` : null;
      const g = planGoal(db, { text: b.text, repo: typeof b.repo === 'string' && b.repo ? b.repo : null }, { repos });
      // A goal's proofs are typed records on its lines (src/proof-write.mjs), checked here so a bad one is refused with its fault.
      // Each of its lines also gives a proof or a short reason (b.reasons: [{ line, reason }]), the same rule as the filing door.
      const faults = coverFaults(b.proofs, b.reasons, doneWhenDetail(g.body).map((l, i) => ({ line: i + 1, text: l.text })), { machines: withEngine(rules.filing?.machines), repos: Object.keys(repos ?? {}) });
      if (faults.length) throw httpError(400, faults.join('; '));
      const stream = typeof b.stream === 'string' && b.stream ? b.stream : null;
      if (stream && !L.lanes.some(l => l.id === stream)) throw httpError(400, `no work stream ${stream}`);
      const view = id => placed([db.ticket(id) ?? { id, source: 'local', title: g.title, body: g.body, repo: g.repo, kind: 'work', job: outcomeJob || REVIEW_JOB, parent: null, lane: null, rank: 0, blockers: [], stage: 'ready' }])[0];
      const seen = evKey ? db.event(evKey) : null;
      if (seen?.ticket) return json(res, 200, view(seen.ticket));
      // An outside tracker connected: the outcome is filed there first, under its id (src/outcomes.mjs fileGoal); the key is kept after.
      if (db.tracker()) {
        const job = tracker?.parentJob ?? outcomeJob;
        const teamFrom = streamTeam(db, stream, { inStream: s => [...board(db, L, db.tickets()).place.values()].filter(p => p.lane === s).map(p => p.id), parentJob: job || REVIEW_JOB }) ?? undefined;
        const t = await fileGoal(db, tracker, g, { key: ck, job, stream, teamFrom, proofs: b.proofs?.length ? b.proofs : null, machines: withEngine(rules.filing?.machines) });
        writeReasons(db, t.id, b.reasons, doneWhenDetail(g.body).map(l => l.text));
        if (evKey) db.addEvent({ key: evKey, source: 'ui', type: 'goal', ticket: t.id, payload: { text: g.body, repo: g.repo } }, { handled: true });
        return json(res, 201, view(t.id));
      }
      writeReasons(db, g.id, b.reasons, doneWhenDetail(g.body).map(l => l.text));
      db.addEvent({ key: evKey ?? `goal:${g.id}`, source: 'ui', type: 'goal', ticket: g.id, payload: { text: g.body, repo: g.repo, ...(b.proofs?.length ? { proofs: b.proofs } : {}) } });
      json(res, 201, view(g.id));
    } },
    { method: 'POST', path: '/api/planner', handler: async ({ req, res, signal }) => {
      const b = await body(req);
      if (typeof b.message !== 'string' || !b.message.trim()) throw httpError(400, 'message is required');
      const r = await planOutcome(agent, { outcome: b.outcome && typeof b.outcome === 'object' ? b.outcome : {}, message: b.message, history: b.history }, { jobs, signal });
      signal.throwIfAborted();
      for (const text of r.body.lessons ?? []) db.keepLesson({ text, source: 'planner' });
      json(res, r.status, r.body);
    } },
    // The intake chat as an AI SDK UI message stream (protocol v1): askQuestion tool parts until the outcome is clear, then proposeOutcome.
    { method: 'POST', path: '/api/planner/stream', handler: async ({ req, res, signal }) => {
      const b = await body(req);
      const msgs = Array.isArray(b.messages) ? b.messages : [];
      if (!msgs.some(m => m?.role === 'user')) throw httpError(400, 'a user message is required');
      if (!agent?.complete) return fail(res, httpError(501, 'no agent configured'));
      const out = await intake(agent, { outcome: b.outcome && typeof b.outcome === 'object' ? b.outcome : {}, messages: msgs }, { jobs, signal });
      signal.throwIfAborted(); // the deadline or the client's leaving decides the reply, not the error part the agent's abort became
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-vercel-ai-ui-message-stream': 'v1' });
      for (const c of out) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end('data: [DONE]\n\n');
    } },
    { method: 'GET', path: '/api/lessons', handler: ({ url, res }) => {
      const scope = url.searchParams.get('scope');
      const status = url.searchParams.get('status');
      if (status !== null && !['proposed', 'kept', 'retired'].includes(status)) throw httpError(400, 'status must be proposed, kept or retired');
      const { limit, offset } = page(url, 1000);
      const all = db.lessons({ status })
        .filter(l => !scope || l.scope === scope || l.scope.split(':')[0] === scope);
      json(res, 200, all.slice(offset, offset + limit).map(lessonView), { 'x-total-count': all.length });
    } },
    { method: 'POST', path: '/api/lessons', handler: async ({ req, res }) => {
      const { text, scope = 'all', status = 'proposed', source } = await body(req);
      if (typeof text !== 'string' || !text.trim()) throw httpError(400, 'text is required');
      if (!['proposed', 'kept'].includes(status)) throw httpError(400, 'status must be proposed or kept');
      const why = db.lessonRefusal(text);
      if (why) throw httpError(400, `lesson text refused: ${why}`);
      const id = db.keepLesson({ text, scope, status, source: typeof source === 'string' ? source : null });
      json(res, 200, lessonView(db.lessons().find(l => l.id === id)));
    } },
    { method: 'POST', path: '/api/lessons/:id', handler: async ({ params, req, res }) => {
      const { status, text } = await body(req);
      if (status != null && !['proposed', 'kept', 'retired'].includes(status)) throw httpError(400, 'status must be proposed, kept or retired');
      let l;
      try { l = db.setLesson(params.id, status, typeof text === 'string' ? text.trim() || null : null); }
      catch (e) { if (e.refusal) throw httpError(400, e.message); throw e; }
      if (!l) throw httpError(404, 'no lesson');
      json(res, 200, lessonView(l));
    } },
    { method: 'GET', path: '/api/integrations', handler: async ({ res, signal }) => json(res, 200, await tools.list({ signal })) },
    { method: 'POST', path: '/api/integrations/:id/install', handler: async ({ params, res, signal }) => {
      json(res, 200, await tools.install(params.id, { signal }));
    } },
    { method: 'GET', path: '/api/config', handler: ({ res }) => {
      if (configFile && settingsKept()) publish({ settings: settingsKept() });
      if (!facts().settings) throw httpError(409, 'no config file');
      json(res, 200, { ...facts().settings, pauses: pauses(db), runnerChanges: runnerChanges(db) });
    } },
    { method: 'POST', path: '/api/config', handler: async ({ req, res }) => {
      if (!saveFile) throw httpError(409, 'no config file');
      const { by, why, ...change } = await body(req);
      const saved = saveSettings(saveFile, change);
      // Both are no-ops when the record already holds the state, so a second try of the same save (a reader thread asked after a slow one) never leaves the pause unrecorded.
      if (saved.paused) beginPause(db, 'owner', { who: by, why });
      else endPause(db, 'owner');
      onSettings(saved); // the controller takes the pause at once: a reload that fails on an unrelated file must not drop it
      syncEngine();
      watcher.config();
      json(res, 200, saved);
    } },
    // The three slot counts, each set on its own: the placing rule and GET /api/cells take them at once, with no restart.
    // A lower count stops no run there: its cells empty as runs end.
    // The counts the engine uses now and every change row (src/slot-counts.mjs); `outcome-factory slots check --three-counts` reads it.
    { method: 'GET', path: '/api/config/slots', handler: ({ res }) => json(res, 200, {
      used: usedCounts(db, L, facts().remote, facts().burst),
      changes: rowsOf(db) }) },
    { method: 'PUT', path: '/api/config/slots', handler: async ({ req, res }) => {
      if (!configFile) throw httpError(409, 'no config file');
      const b = await body(req);
      await fromApp(req, 'slot counts', b);
      const was = JSON.parse(await readFile(configFile, 'utf8')).adapters?.agent?.remoteSlots ?? null;
      const r = putSlots(db, configFile, b, 'app or API', log);
      L = r.layout;
      if (JSON.stringify(was) !== JSON.stringify(r.remoteSlots)) noteRunnerChange(db, { what: 'remoteSlots', by: 'the API', from: was, to: r.remoteSlots }, log);
      agent?.setRemote?.(r.remoteSlots); syncEngine();
      placeMemo = lastList = null;
      watcher.config();
      json(res, 200, { 'production-mac': r['production-mac'], railway: r.railway, 'this-mac': r['this-mac'] });
    } },
    // The model of each kind of job. A change applies to the next step on every machine, with no restart; a step that runs keeps its own.
    { method: 'GET', path: '/api/config/models', handler: async ({ res }) => {
      if (configFile) publish({ models: modelsOf(JSON.parse(await readFile(configFile, 'utf8')).adapters?.agent) });
      if (!facts().models) throw httpError(409, 'no config file');
      json(res, 200, { models: facts().models });
    } },
    { method: 'PUT', path: '/api/config/models', handler: async ({ req, res }) => {
      if (!configFile) throw httpError(409, 'no config file');
      const b = await body(req);
      await fromApp(req, 'job models', b);
      const set = setModelChoices(configFile, b);
      agent?.setModels?.(set);
      watcher.config();
      json(res, 200, { models: modelsOf(set) });
    } },
    { method: 'GET', path: '/api/roles', handler: async ({ res, signal }) => {
      if (!configFile) throw httpError(409, 'no config file');
      json(res, 200, await roles(tools, configFile, { signal }));
    } },
    { method: 'POST', path: '/api/roles/:role', handler: async ({ params, req, res, signal }) => {
      if (!configFile) throw httpError(409, 'no config file');
      json(res, 200, await choose(tools, configFile, params.role, (await body(req)).tool ?? null, { signal }));
    } },
    // The tree of an outcome's Done-when lines: each line with its parents (the lines its After row names) and its children.
    { method: 'GET', path: '/api/outcomes/:id/lines', handler: ({ params, url, res }) => {
      const lines = db.lines(params.id);
      if (!db.ticket(params.id) && !lines.length) throw httpError(404, 'no outcome');
      json(res, 200, [...lineTree(lines), ...(url.searchParams.get(PLANTED_FLAG) === '1' ? plantedProofs() : [])]);
    } },
    { method: 'GET', path: '/api/metrics', handler: ({ url, res }) => {
      const ticket = url.searchParams.get('ticket');
      if (!ticket) throw httpError(400, 'ticket is required');
      const lines = db.lines(ticket);
      if (!db.ticket(ticket) && !lines.length) throw httpError(404, 'no ticket');
      json(res, 200, lines.filter(l => l.value != null).map(({ line, text, value, at }) => ({ line, text, value, at })));
    } },
    // The app's door: source is always 'ui' and the types are the ones the spec's Event names, those the controller acts on (a type with no handler would
    // answer 200 and do nothing). A tracker event comes only from its adapter, so this door cannot forge tracker truth.
    { method: 'POST', path: '/api/events', handler: async ({ req, res }) => {
      const ev = await body(req);
      // Its key is namespaced, so it cannot collide with a tracker event's key (linear:ID:ts) and swallow it, and its
      // payload is checked per type, so a bad one is refused here, not dead-lettered by the controller later.
      const p = ev.payload;
      if (ev.type === 'ticket.upsert') {
        if (!p || typeof p !== 'object' || Array.isArray(p)) throw httpError(400, 'payload must be an object');
        const bad = Object.keys(p).filter(k => !UI_TICKET_FIELDS.includes(k));
        if (bad.length) throw httpError(400, `payload may not set: ${bad.join(', ')}`);
        try { assertValid('ticket', { ...p, source: 'ui' }); } catch (e) { throw httpError(400, e.message, { details: e.errors }); }
        // A ticket a tracker (or any other source) owns is that source's truth: this door only makes and edits the app's own.
        const own = db.ticket(p.id);
        if (own && !['ui', 'cli', 'local'].includes(own.source)) throw httpError(409, `${p.id} is owned by ${own.source}`, { code: 'ticket_owned' });
        // With an outside tracker connected, a new ticket is filed in it through the one ticket door, never made here.
        if (!own && db.tracker()) throw httpError(409, `${p.id} is not in ${db.tracker()}, and this door makes no ticket while it is connected: file it through POST /api/filing`, { code: 'not_in_tracker' });
        if (!own) await noBuildFiles(req);
      }
      if (ev.type === 'note' && (typeof p?.text !== 'string' || typeof ev.ticket !== 'string' || !ev.ticket)) throw httpError(400, 'a note needs a text and a ticket');
      if (ev.type === 'note' && !db.ticket(ev.ticket)) throw httpError(404, 'no ticket');
      const added = db.addEvent({ ...ev, key: `ui:${ev.key}`, source: 'ui' });
      json(res, added ? 201 : 200, { added });
    } },
  ];
  // The routes that call a model or start a process: each has a deadline (504 when it passes), an abort signal that
  // fires when the client leaves or the deadline passes, and a share of a small in-flight limit per class, model or process (429 above it).
  const MODEL = limits.model ?? MODEL_MS, PROC = limits.process ?? 30_000;
  const guards = new Map([['POST /api/planner', ['model', MODEL]], ['POST /api/planner/stream', ['model', MODEL]], ['POST /api/outcomes/:id/chat', ['model', MODEL]], ['POST /api/questions/:ticket/chat', ['model', MODEL]], ['POST /api/chats/:kind/:id', ['model', MODEL]], ['GET /api/integrations', ['process', PROC]],
    ['POST /api/integrations/:id/install', ['process', limits.install ?? 6 * 60_000]], ['GET /api/roles', ['process', PROC]], ['POST /api/roles/:role', ['process', PROC]]]);
  // Each class (model calls, process routes) has its own in-flight count, so slow planner calls cannot take every
  // slot and lock the cheap settings reads out.
  const maxBusy = limits.busy ?? 4;
  const busyBy = { model: 0, process: 0 };
  const guarded = async ([cls, ms], handler, ctx) => {
    if (busyBy[cls] >= maxBusy) return fail(ctx.res, httpError(429, 'busy', { code: 'busy' }), { 'retry-after': '5' });
    busyBy[cls]++;
    const ac = new AbortController();
    const left = () => { if (!ctx.res.writableEnded) ac.abort(httpError(499, 'client left')); };
    ctx.res.on('close', left);
    const timer = setTimeout(() => ac.abort(httpError(504, 'timed out')), ms);
    const stop = new Promise((_, no) => ac.signal.addEventListener('abort', () => no(ac.signal.reason), { once: true }));
    stop.catch(() => {});
    const work = handler({ ...ctx, signal: ac.signal });
    work.catch(() => {}); // when the deadline wins, a late failure of the work is not reported again
    try { return await Promise.race([work, stop]); }
    finally { clearTimeout(timer); ctx.res.off('close', left); busyBy[cls]--; if (!ac.signal.aborted) ac.abort(); }
  };
  // A JSON body is checked against its operation's requestBody schema in docs/openapi.json before the handler runs: a body the spec
  // refuses never reaches a handler, and a body the spec allows is the handler's to run. No route checks a field the spec states.
  const compiled = routes.map(r => {
    const spec = bodySpec(r.method, r.path);
    const handler = !spec ? r.handler : async ctx => {
      const b = await body(ctx.req);
      if (spec.required || !noBody.has(ctx.req)) {
        const faults = bodyFaults(spec.schema, b);
        if (faults.length) throw httpError(400, `body is invalid: ${faults.join('; ')}`, { details: faults });
      }
      return r.handler(ctx);
    };
    return { ...r, handler, re: new RegExp(`^${r.path.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`) };
  });

  // Railway's total is its limit while a burst is open, and never fewer than the cells that exist (src/place.mjs cellView).
  function slotsView() {
    const { local: here, remote: far, burst: onCells } = cells(db), burstOf = facts().burst, b = burstOf && openBurst(db), alive = burstCells(db).filter(c => c.state === 'up' || c.state === 'starting').length;
    return { used: here.length + far.length, total: L.total, burst: { used: onCells.length, total: Math.max(alive, b ? Math.min(burstOf.maxCells, limitOf(db, cellsKey(), burstOf.cells)) : 0) } };
  }
  // The rates of the last 7 days of finished work, kept for a minute: each finished ticket's slot hours, by job.
  let ratesMemo = null;
  const ratesNow = () => {
    const at = Date.now();
    if (ratesMemo && at - ratesMemo.at < 60_000) return ratesMemo.rates;
    const runs = db.raw.prepare(`SELECT ticket, job, started, ended FROM runs WHERE state='done' AND ended >= ? AND job IN (${Object.keys(FIXED).map(() => '?').join(',')})`).all(at - 7 * 864e5, ...Object.keys(FIXED));
    ratesMemo = { at, rates: ratesOf(runs, null) };
    return ratesMemo.rates;
  };
  // The forecast plays the whole queue forward, so one ticket moving can shift every time after it: it cannot follow single events. The
  // stream's read keeps it for FORECAST_MS and works it out again after that, only while a window is open (the stream reads nothing else).
  // The cost is one whole play of the board each FORECAST_MS, never one for each change. The counts and rates are worked out each read.
  const FORECAST_MS = 5000;
  let forecast = null, forecastWanted = false;
  const tpWait = () => { const w = forecastWanted && forecast ? forecast.at + FORECAST_MS - Date.now() : 0; forecastWanted = false; return w > 0 ? w : 0; };
  async function throughputNow({ fresh = true } = {}) {
    const ctx = placeCtx(), at = Date.now();
    if (!fresh && !ctx.throughput && forecast && at - forecast.at < FORECAST_MS) { ctx.throughput = forecast.value; forecastWanted = forecast.change !== db.meta('change'); }
    if (!ctx.throughput) {
      const { B, all } = ctx, rates = ratesNow(), hours = rates.hours;
      const route = t => B.route(t), streamOf = t => B.place.get(outcomeKey(t))?.lane ?? null;
      const before = startOrder(db, L); // the scheduler's own order (src/router.mjs)
      const lanes = listed(L.lanes, order).map(l => ({ id: l.id, name: nameOf(l), slots: l.slots, off: modeOf(l) === 'off' }));
      // The outcomes finished over 7 days (lines, end of last run) give the expected work each open line still brings (the Home page's rule).
      const ends = new Map(db.raw.prepare(`SELECT ticket, max(ended) ended FROM runs WHERE ended IS NOT NULL GROUP BY ticket`).all().map(r => [r.ticket, r.ended])), allLines = db.allLines();
      const done = finishedOutcomes(all, at, id => ends.get(id), id => allLines.get(id)?.length ?? 0), x = expectedExtra(all, new Map(done.map(f => [f.id, f])), at, { ticketHours: hours.build });
      const p = throughputPlan(all, { asking: new Set(db.openQuestionIds()), lanes, pools: L.pools, total: L.total, route, streamOf, before, used: usage(db, L, B), hours, lines: allLines, each: x ? x.perLine * hours.build : 0, now: at, awaiting: new Set(all.filter(t => awaitsVersion(db, t)).map(t => t.id)) });
      const finished = new Map(db.raw.prepare(`SELECT ticket, job, max(ended) ended FROM runs WHERE state='done' AND ended IS NOT NULL GROUP BY ticket`).all().map(r => [r.ticket, r]));
      // Two more facts of the same read: the hours filed while judging, and the outcomes finished over 7 days (lines, end of last run).
      const week = at - 7 * 864e5, runs = db.raw.prepare(`SELECT started, ended, ticket, job FROM runs WHERE job IN ('review','proof-check') AND (ended IS NULL OR ended >= ?)`).all(week - 36e5).map(r => [r.started, r.ended, r.ticket, r.job]);
      ctx.throughput = { p, rates, pace: throughputPace(all, finished, at, hours), selfFiled: filedWhileJudging(all, runs, at), finishedOutcomes: done };
      if (!fresh) forecast = { at, change: db.meta('change'), value: ctx.throughput };
    }
    const { p, rates, pace, selfFiled, finishedOutcomes: finishedFacts } = ctx.throughput, { spans, streams, ...rest } = p;
    if (live && fresh) try { publish({ meters: await machine.read() }); } catch {} // the stream's own read takes the meters as kept: it starts no process
    const m = facts().meters ?? {}, perHour = rates.unitsPerHour ?? UNITS_PER_HOUR;
    // turns: always empty. No ticket waits for a turn now, and an older page still reads the field.
    const { B, all } = placeCtx(), lanesNow = listed(L.lanes, order).map(l => ({ id: l.id, name: nameOf(l), slots: l.slots }));
    const home = homeRead({ all, lanes: lanesNow, streamOf: t => B.place.get(outcomeKey(t))?.lane ?? null, asking: db.openQuestionIds(), runs: workingRuns(db), slots: slotsView(), paused: isPaused(), meters: m, now: at });
    return { at, paused: isPaused() || false, rates, streams, home, factory: { ...rest, turns: [], pace, selfFiled, finishedOutcomes: finishedFacts, units: unitsAhead(m.units, spans, perHour, at), credit: creditAhead(m.credit, at) } };
  }
  function stats() {
    const stages = db.stageCounts();
    const running = workingRuns(db);
    const used = usage(db, L, placeCtx().B, running);
    const done = db.doneRuns(10).map(r => r.ended - r.started);
    const group = ms => ({ ms, avg_ms: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : null });
    const pulls = storedPullCounts(db);
    return {
      stages,
      lanes: [...listed(L.lanes, order), ...L.pools].map(l => ({ id: l.id, ...(L.lanes.includes(l) && { name: nameOf(l) }), used: used[l.id] ?? 0, slots: l.slots })),
      // The slots of this Mac and the other machine, and Railway's as `burst`: the busy cells GET /api/cells shows, side jobs aside.
      slots: slotsView(),
      capacity_until: capacityUntil(),
      guard: db.guardReason(),
      pauses: pauses(db),
      // The heat cap: the Settings total, the total new starts may fill now, and why it is lower ('hot', or null).
      heat: (h => ({ settings: L.total, total: h ? Math.min(h.total, L.total) : L.total, reason: h?.reason ?? null }))(db.heat()),
      // What the engine says needs a person (a lost Claude login, an outage): the Mac app shows these with their fix.
      alarms: [...db.alarms().filter(a => a.key.startsWith('engine:')).map(a => ({ key: a.key, text: a.text, ...(a.class === 'owner' && { todo: todoOf(a.key) }), ...(a.key.startsWith('engine:refused:') && { retry: true }) })), ...ownerAlarms(db)],
      claim_to_done: { last5: group(done.slice(0, 5)), prev5: group(done.slice(5, 10)) },
      totals: totals(db, L.lanes.filter(l => !l.catchAll).length),
      // Pull requests opened, merged and open now, as the last stale pass stored them; left out until one has run.
      ...(pulls && { pull_requests: pulls }),
      stopped: db.stoppedIds().map(id => {
        const { kind = null, class: cls = null, error = null } = db.entries(id, 'finding').at(-1)?.body ?? {};
        return { id, kind, class: cls, error };
      }),
      // How long the newest proof checks waited between taken and started, newest first (src/proof-schedule.mjs proofWaits).
      proof_wait: (w => ({ last: w, avg_ms: w.length ? Math.round(w.reduce((a, x) => a + x.waited_ms, 0) / w.length) : null, max_ms: w.length ? Math.max(...w.map(x => x.waited_ms)) : null }))(proofWaits(db, 10)),
      ...(trackerHealth(db) && { tracker: trackerHealth(db) }),
      // The tracker's rate limit (its end, or null) and its calls of the last hour by kind, most first (adapters/tracker/core.mjs).
      ...(tracker?.limit && { tracker_limit: (({ until = null, remaining = null, calls = [] } = {}) => ({ until, remaining, calls }))(tracker.limit()) }),
    };
  }

  // The people a private-network proxy may let through, by the login it vouches for, and the one https address its page is served on.
  const allowedLogins = new Set((proxy.logins ?? []).map(l => String(l).toLowerCase()));
  const proxyOrigin = proxy.origin ? new URL(proxy.origin).origin : null;
  // Tailscale Serve sets Tailscale-User-Login itself and strips the client's own copy; it sets none on Funnel traffic, which it marks with Tailscale-Funnel-Request.
  function proxiedRefusal(req) {
    const h = req.headers;
    if (h['tailscale-funnel-request'] !== undefined) return 'public requests are not allowed';
    const login = String(h['tailscale-user-login'] ?? '').toLowerCase();
    if (!login || !allowedLogins.has(login)) return 'login not allowed';
    return LOOPBACK_HOST.test(h.host ?? '') || (proxyOrigin && h.host === new URL(proxyOrigin).host) ? null : 'host not allowed';
  }
  // Through a proxy the page is on the one https address of the settings, so the plain http address of the Host is no origin of ours.
  function allowOrigin(origin, host, proxied) {
    if (!origin) return null;
    return (!proxied && origin === `http://${host}`) || origin === proxyOrigin || cors.includes(origin) || cors.includes('*') ? origin : null;
  }
  // The page at `id` answers GET and HEAD for the files of its manifest, with byte ranges (a video does not play in WebKit without them).
  function servePage(req, res, p, id) {
    const plain = (code, text) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' }); res.end(text); };
    // Behind the front process a request comes over a local socket, which has no address: only this machine can reach that socket, and
    // the front listens on 127.0.0.1 alone and passes a proxy's headers on, so the check below still refuses a proxied request.
    const from = req.socket.remoteAddress, here = from === undefined || /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(from);
    if (!here || Object.keys(req.headers).some(k => PROXY_HEADER.test(k))) return plain(403, 'a page opens only on the engine machine');
    if (req.method !== 'GET' && req.method !== 'HEAD') return plain(405, 'method not allowed');
    const page = pageOf(db, id);
    if (!page) return plain(404, 'no page');
    let rel;
    try { rel = decodeURIComponent(p).replace(/^\/+/, '') || page.entry; } catch { return plain(400, 'bad path'); }
    const hash = Object.hasOwn(page.files, rel) ? page.files[rel] : null;
    const b = hash && db.blob(hash);
    if (!b) return plain(404, 'no such file');
    const data = Buffer.from(b.data), size = data.length;
    const head = { 'content-type': typeOfPage(rel), 'accept-ranges': 'bytes', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      // The page's own files only: nothing it runs can call the engine or send anything out.
      'content-security-policy': "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self'; form-action 'none'; base-uri 'self'" };
    const range = rangeOf(req.headers.range, size);
    if (range === 'bad') { res.writeHead(416, { ...head, 'content-range': `bytes */${size}` }); return res.end(); }
    if (range) {
      res.writeHead(206, { ...head, 'content-range': `bytes ${range.start}-${range.end}/${size}`, 'content-length': range.end - range.start + 1 });
      return res.end(req.method === 'HEAD' ? undefined : data.subarray(range.start, range.end + 1));
    }
    res.writeHead(200, { ...head, 'content-length': size });
    res.end(req.method === 'HEAD' ? undefined : data);
  }
  let passAt = 0; // when the engine last finished a pass (server.publish)
  let closing = false; // the engine is stopping: a press then answers with that reason
  namePages(db); // a page kept before names existed gets its readable address now
  // An engine that died part way left a sign-in file and a setup that says running: the file goes, the setup goes on from its first step not done.
  // A run of commands that said running when the engine died has an unknown step; a run that waits for its machine is looked at every 30 seconds.
  if (commandRun) { recoverRuns(db); const beat = setInterval(async () => { await commandRun.look?.().catch(() => {}); for (const p of tickWaiting(db, commandRun)) p.catch(e => log(`run of commands: ${e?.message}`)); }, commandRun.tickMs ?? 30_000); beat.unref(); commandRun.stopTick = () => clearInterval(beat); }
  if (npmSetup) { sweepTemp(npmSetup.tmpRoot); for (const p of unfinished(db)) runSetup(db, p, npmSetup).catch(e => log(`npm setup of ${p}: ${e?.message}`)); }
  // Each set-up package is read at npm again and again until its first real release is recorded (src/npm-publish.mjs).
  const npmWatch = npmSetup?.registry ? setInterval(() => passPublished(db, { registry: npmSetup.registry, log }).catch(e => log(`npm publish pass: ${e?.message}`)), npmSetup.recheckMs ?? NPM_RECHECK_MS) : null;
  npmWatch?.unref();
  const server = createServer(async (req, res) => {
    let p = '';
    try {
      const url = parseUrl(req.url);
      p = url.pathname;
      if (p.startsWith('/hooks/') && req.method === 'POST') return await hooks(req, res, p.slice(7));
      // A page the owner judges is served from its own origin, a host name of its own (<id>.page.localhost: browsers send *.localhost to
      // this machine): its script is another origin than the engine's, so it can read neither the token nor the API. Only a request
      // from this machine, with no proxy header, reaches it, and it holds no secret in its address.
      const hostName = String(req.headers.host ?? '').toLowerCase();
      const oldHost = OLD_PAGE_HOST.exec(hostName), pageHost = oldHost ?? PAGE_HOST.exec(hostName);
      if (pageHost) return servePage(req, res, p, oldHost ? pageHost[1] : pageIdOf(db, pageHost[1]) ?? '');
      const blob = req.method === 'GET' && /^\/api\/blobs\/[^/]+$/.test(p); // its SHA-256 is the capability: a link in a comment or an <img> works, on the public address too
      const picture = req.method === 'GET' && /^\/api\/notes\/pictures\/[^/]+\/[^/]+$/.test(p); // a public release file: an <img> on the What's new page needs no token
      const host = req.headers.host ?? '';
      // A request through a proxy, or for another Host, passes only for an allowed login. A blob link on a bare public address (no proxy header) stays open: its hash is its capability.
      const forwarded = Object.keys(req.headers).some(k => PROXY_HEADER.test(k)), foreign = !LOOPBACK_HOST.test(host), proxied = forwarded || foreign;
      if (forwarded || (!blob && foreign)) {
        const why = proxiedRefusal(req);
        if (why) return fail(res, httpError(403, why));
      }
      if (p.startsWith('/api/')) {
        // Every answer carries the change number of the board as it was when the answer was written: a save's answer says what the save
        // reached, and a list says how new it is (the front process, src/front.mjs, keeps it with the list it holds).
        const writeHead = res.writeHead.bind(res);
        res.writeHead = (...a) => { if (!res.headersSent) { try { res.setHeader('x-change', String(res.heldChange ?? db.meta('change') ?? 0)); } catch {} } return writeHead(...a); };
        const origin = allowOrigin(req.headers.origin, req.headers.host, proxied);
        if (origin) {
          res.setHeader('access-control-allow-origin', origin);
          res.setHeader('vary', 'origin');
          res.setHeader('access-control-expose-headers', 'x-total-count, x-change');
        }
        if (req.method === 'OPTIONS') {
          if (origin) {
            res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
            res.setHeader('access-control-allow-headers', 'authorization, content-type, idempotency-key, last-event-id');
            res.setHeader('access-control-max-age', '600');
          }
          res.writeHead(204); return res.end();
        }
        const matches = compiled.map(r => ({ r, m: r.re.exec(p) })).filter(x => x.m);
        if (!matches.length) return fail(res, httpError(404, 'no route'));
        const hit = matches.find(x => x.r.method === req.method);
        if (!hit) return fail(res, httpError(405, 'method not allowed'), { allow: matches.map(x => x.r.method).join(', ') });
        // A write from a page on another origin is refused, not only unanswered: CORS hides the reply, the request would still run.
        if (req.method !== 'GET' && req.headers.origin && !origin) return fail(res, httpError(403, 'origin not allowed'));
        // With a token set, every /api/ route needs it, reads included; only the version probe, a blob and a note's picture are open.
        const sent = Buffer.from(String(req.headers.authorization ?? (p === '/api/stream' && url.searchParams.has('token') ? `Bearer ${url.searchParams.get('token')}` : '')));
        const want = Buffer.from(`Bearer ${token}`);
        // A job's own token (src/api.mjs, jobToken) opens only the two limiter routes: a job's gh write asks for a turn there.
        const job = token && req.method === 'POST' && /^\/api\/(limiter\/(turn|settle)|spillproof\/found)$/.test(p) && (jobWant => sent.length === jobWant.length && timingSafeEqual(sent, jobWant))(Buffer.from(`Bearer ${jobToken(token)}`));
        const isOwner = token && sent.length === want.length && timingSafeEqual(sent, want);
        if (isOwner) owners.add(req);
        const fileWant = Buffer.from(`Bearer ${fileToken(token)}`); // the token in engine.json: every route but the owner-only ones
        const isFile = token && sent.length === fileWant.length && timingSafeEqual(sent, fileWant);
        if (token && !job && !(blob || picture || (req.method === 'GET' && p === '/api/version')) && !isOwner && !isFile) return fail(res, httpError(401, 'token missing or wrong'));
        const params = Object.fromEntries(Object.entries(hit.m.groups ?? {}).map(([k, v]) => [k, decodeURIComponent(v)]));
        syncEngine(); loadFacts();
        const guard = guards.get(`${hit.r.method} ${hit.r.path}`);
        const go = () => guard ? guarded(guard, hit.r.handler, { req, res, url, params }) : hit.r.handler({ req, res, url, params });
        // A save of the window that finds the write lock held by a job tries it for SAVE_TRY_MS and tries again after a pause: the engine's one
        // thread never sits the full busy wait (5 s) in the lock, which held every other save and read behind it. Past SAVE_LAND_MS it is refused (503).
        const run = req.method !== 'GET' && req.method !== 'HEAD' && !job ? () => landSave(() => saving.run(true, go)) : go;
        // A save that carries an idempotency-key lands once: a copy sent again after a restart gets the first answer (src/idempotency.mjs).
        const ik = req.method !== 'GET' && req.method !== 'HEAD' && !job ? req.headers['idempotency-key'] : null;
        const timed = req.method !== 'GET' && req.method !== 'HEAD' && !job, t0 = Date.now();
        let noted = false;
        try { return await (typeof ik === 'string' && ik ? once(db, `${req.method} ${p}`, ik, res, run) : run()); }
        catch (e) { if (timed) { noted = true; saveNote(`${req.method} ${hit.r.path}`, Date.now() - t0, e.status ?? 500, e.message); } throw e; }
        finally { if (timed && !noted && Date.now() - t0 > SAVE_SLOW_MS) saveNote(`${req.method} ${hit.r.path}`, Date.now() - t0, res.statusCode, 'slow'); }
      }
      if (!web) return fail(res, httpError(404, 'no web'));
      if (p === '/' || !root) root = await realpath(web);
      const inside = f => { const rel = relative(root, f); return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); };
      const file = await realpath(join(root, p === '/' ? 'index.html' : p)).catch(e => { throw e.code === 'ENOENT' ? httpError(404, 'no such file') : e; });
      if (!inside(file)) return fail(res, httpError(403, 'path outside the web folder'));
      if (!(await stat(file)).isFile()) return fail(res, httpError(404, 'no such file'));
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': typeOfPage(file), 'cache-control': 'no-cache' });
      res.end(data);
    } catch (e) {
      const api = e.apiError ? e : e.status >= 400 && e.status < 500 ? httpError(e.status, e.message, { code: /^[a-z_]+$/.test(e.code) ? e.code : undefined, details: e.details }) : e instanceof URIError || e.errors ? httpError(400, e.message, { details: e.errors }) : null;
      if (!api) log('api error', req.method, p, e);
      if (res.headersSent || res.writableEnded) return res.end();
      fail(res, api ?? httpError(500, 'internal error'));
    }
  });
  server.on('connection', socket => { caller({ headers: {}, socket }).catch(() => {}); }); // the look at the other end starts before its first request
  server.on('clientError', (_e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); });
  server.door = door; // the one ticket door for the engine's own runs: a build that gives a filing plan in its result (src/end-checks.mjs)
  // After each pass the engine also keeps the other machine's meter in the record, at most every 5 s, so the reader thread answers the cells
  // with the same guard hold the engine would give.
  let remoteAt = 0;
  const keepRemote = () => {
    if (!live || !agent?.remoteSlots?.guard || !machine.remote || Date.now() - remoteAt < 5000) return;
    remoteAt = Date.now();
    Promise.resolve(machine.remote()).then(m => { if (m) publish({ remoteMeter: m }); }, () => {}).catch(() => {});
  };
  server.publish = () => { passAt = Date.now(); keepRemote(); return syncEngine(); }; // the engine calls it after each tick
  server.figuresCost = figuresCost;
  server.changed = () => { syncEngine(); watcher.config(); }; // the controller's pause or guard reason changed (it is a meta write: no row sends a frame)
  server.configure = next => { order = next.laneOrder ?? []; L = layout(next.lanes ?? [], next.machineSlots ?? next.slots, next.pools ?? [], next.sideJobs, order); machine.configure(next.meters, next.guard); syncEngine(); watcher.config(); };
  server.routes = [...routes.map(({ method, path }) => ({ method, path })), ...hooks.names.map(n => ({ method: 'POST', path: `/hooks/${n}` }))];
  const close = server.close.bind(server);
  server.close = cb => { closing = true; answers_.drain(); clearInterval(npmWatch); commandRun?.stopTick?.(); watcher.close(); previews.stopAll(); return close(cb); };
  // What a proxy's rules say of one request, for a thread that answers from its own copy (src/front-ticket.mjs): the refusal (null when it passes)
  // and the origin to name in the answer, as the handler above decides them.
  server.warmList = () => { placedAll(); }; // the reader builds the whole list on its own clock too (src/front-ticket.mjs)
  server.keptLists = () => ({ lists: (placeMemo?.ctx.list ? 1 : 0) + (lastList ? 1 : 0), pages: placeMemo?.ctx.pages?.size ?? 0 }); // what the reader holds of the list (tests/front-reader-heap-steady.test.mjs)
  server.placeCtx = () => placeCtx(); // the ticket reader builds the memo on its own clock (src/front-ticket.mjs)
  server.proxyJudge = req => {
    const host = req.headers.host ?? '', forwarded = Object.keys(req.headers).some(k => PROXY_HEADER.test(k)), foreign = !LOOPBACK_HOST.test(host);
    return { refusal: forwarded || foreign ? proxiedRefusal(req) : null, origin: allowOrigin(req.headers.origin, host, forwarded || foreign) };
  };
  return server;
}
