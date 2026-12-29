// Run the commands of a question when the owner presses Run (the one-press run).
//
// The card shows the commands, the need of each, the machine, the folder and the commit of a script, and gives a fingerprint of that. The
// owner's press sends it back. The engine reads the question again, makes the fingerprint again from what it knows now, and starts only when
// the two are the same; any difference draws the card again and asks again. The same check runs when a waiting run starts and before every step.
//
// One command is one step. The steps run in order (src/step-run.mjs) and the run stops at the first that fails, keeping its output; Try again
// starts from that step. A question has at most one run. Records are rows of the entries of kind `command-run`, the newest row is the state:
//   command-run:<ticket>:<round>:<n>  { ticket, round, state, fingerprint, canon, machine, folder, steps: [{ command, state, code?, output?, reason?, at? }],
//                                       pressedAt, waitingSince?, reason?, closed? }
//   state: waiting | running | failed | stopped | unknown | changed | canceled | expired | done
//   step state: pending | running | done | failed | stopped | unknown
// A step that ran when the engine died is `unknown`: it is never run again without the owner's press.
//
// A command runs here (cell/receiver/command.mjs: no variable of the engine or the board, no shell, no input, ended with its whole process group)
// or, for another Mac, through the receiver that machine already has (POST /command, the same token): the engine signs each step with the
// fingerprint, and the receiver refuses a request without that signature.
import { runStep, argvOf, childEnv, signPress, fingerprintOf, IDLE_MS } from '../cell/receiver/command.mjs';
import { placeOf } from './command-place.mjs';
import { commandsOf, answer } from './questions.mjs';
import { Fail, runSteps, begin as beginRun, end as endRun, stop as stopRun, isActive, scrub } from './step-run.mjs';

export const KIND = 'command-run';
export const ASK_MS = 10 * 60_000; // the second press is good for this long, for the one command it names
export const WAIT_MS = 24 * 3600_000; // a run that waits for its machine this long asks again
export const OPEN = ['running', 'waiting'];
const RESUME = ['failed', 'stopped', 'unknown', 'asking'];
const GAP = 3500; // the characters of one step's output that go back to the build

export class PressError extends Error { constructor(status, message, code, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; } }

const prefixOf = (t, r) => `${KIND}:${t}:${r}:`;
const keyOf = (t, r) => `${t}#${r}`; // the key of the one run of a question in this process
const rows = (db, t, r) => db.keyed(prefixOf(t, r)).sort((a, b) => Number(a.key.split(':').at(-1)) - Number(b.key.split(':').at(-1)));
export const runOf = (db, ticket, round) => rows(db, ticket, round).at(-1)?.body ?? null;
// A new row, the newest being the state. false when the key is taken (a second press at the same moment).
function put(db, rec) {
  const n = rows(db, rec.ticket, rec.round).length + 1;
  return db.addEntry({ ticket: rec.ticket, kind: KIND, key: `${prefixOf(rec.ticket, rec.round)}${n}`, body: rec });
}
const change = (db, rec, patch) => { const next = { ...rec, ...patch }; put(db, next); return next; };
const stepsOf = (rec, i, patch) => rec.steps.map((s, k) => (k === i ? { ...s, ...patch } : s));

// ---- what the card shows, and its fingerprint
// deps.env() gives what the engine knows now: { self, machines, repos, enginePort, folders }; deps.receivers(machine) the receiver of a Mac, or null.
export function decide(question, deps) {
  const env = deps.env?.() ?? {}, given = question?.where?.facts ?? question?.commandFacts, facts = given && typeof given === 'object' ? given : {}; // the facts the build gave, kept with the question
  const where = placeOf(commandsOf(question), facts, env);
  const remote = !!where.machine && where.machine !== env.self && !!env.machines;
  // A Mac with no receiver cannot take a run: the card keeps Copy, and says why.
  if (remote && where.steps.length && !deps.receivers?.(where.machine) && ['here', 'machine', 'undo'].includes(where.place)) {
    return finish({ ...where, place: 'nowhere', runnable: false, reason: `The machine "${where.machine}" has no receiver the engine can send a run to, so the commands are yours to copy.` }, facts, env, remote);
  }
  return finish(where, facts, env, remote);
}
// A card with a command that cannot be undone. The engine writes the loss lines from its own list; the build's words (what is lost, what is kept,
// whether a copy is made first) are shown beside them and never replace them. Without them the question goes back to the build.
function undoOf(where, facts) {
  if (where.place !== 'undo' || !where.losses?.length) return null;
  const txt = v => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 600) : null);
  const lost = txt(facts.lost), kept = txt(facts.kept), copy = facts.copy === true, check = copy ? where.check?.command ?? null : null;
  const back = !lost || !kept ? 'The build did not say in plain words what is lost and what is kept, so the question goes back to the build.'
    : copy && !check ? 'The build says a copy is made first, but gives no check from the fixed list, so the question goes back to the build.' : null;
  return { losses: where.losses, lines: where.losses.map(l => l.line), lost, kept, copy, check, back };
}
function finish(where, facts, env, remote) {
  const folder = typeof facts.folder === 'string' && facts.folder ? facts.folder : null;
  const undo = undoOf(where, facts);
  const canon = { commands: where.steps.map(s => s.command), needs: where.steps.map(s => [...s.needs].sort()), machine: where.machine ?? null, folder, scripts: where.steps.map(s => s.script ?? null), ...(undo ? { loss: { lines: undo.lines, lost: undo.lost, kept: undo.kept, check: undo.check } } : {}) };
  return { where, canon, fingerprint: fingerprintOf(canon), remote, undo, runnable: undo ? !undo.back : where.runnable, folder: folder ? env.folders?.[folder] ?? null : env.folder ?? null };
}
// A place that runs: here or another machine. Faults that only say the machine is off or cannot be reached let the run wait for it.
const GONE = ['machine-off', 'machine-unreachable'];
const waits = d => d.where.faults.length > 0 && d.where.faults.every(f => GONE.includes(f.kind));
const runs = d => d.where.steps.length > 0 && (['here', 'machine'].includes(d.where.place) || !!d.undo) && (d.runnable || waits(d));

// The card's view: what to show before the press, and the run so far.
export function view(db, ticket, round, deps) {
  const q = db.entries(ticket, 'question').find(e => e.round === round)?.body;
  if (!q) return null;
  const d = decide(q, deps), rec = runOf(db, ticket, round);
  const cardUndo = d.undo ? { lines: d.undo.lines, lost: d.undo.lost, kept: d.undo.kept, copy: d.undo.copy, back: d.undo.back, asking: rec?.state === 'asking', next: rec?.next ?? null, safeFirst: true, commandEnterStarts: false } : null;
  return { round, place: d.where.place, reason: d.undo?.back || d.where.reason, ...(cardUndo ? { undo: cardUndo } : {}), machine: d.where.machine, runnable: runs(d), waits: waits(d), fingerprint: d.fingerprint, run: rec ? publicRun(rec) : null };
}
export const publicRun = rec => ({ state: rec.state, reason: rec.reason ?? null, machine: rec.machine, pressedAt: rec.pressedAt, ...(rec.waitingSince ? { waitingSince: rec.waitingSince } : {}), steps: rec.steps.map(s => ({ command: s.command, state: s.state, ...(s.code !== undefined ? { code: s.code } : {}), ...(s.output ? { output: s.output } : {}), ...(s.reason ? { reason: s.reason } : {}) })) });

// ---- the press
// Only the owner's press starts a run: `by` is "owner" for the app's own press. A build session is refused by the route (ownerOnly) before this;
// the chat and the supervisor send another `by` or none, and are refused here. Gives { started, state, done } with `done` the promise of the run.
export function press(db, { ticket, round, fingerprint, by, confirm }, deps) {
  if (by !== 'owner') throw new PressError(403, 'only the owner\'s press runs the commands of a question', 'not_owner_press');
  const open = db.openQuestion(ticket);
  if (!open || open.round !== round) throw new PressError(409, 'no question is open in that round', 'no_question');
  const d = decide(open.body, deps);
  if (!d.where.steps.length) throw new PressError(409, 'the question has no command', 'no_command');
  if (typeof fingerprint !== 'string' || fingerprint !== d.fingerprint) throw new PressError(409, 'the card changed since you saw it: it is drawn again, and you are asked again', 'card_changed', { fingerprint: d.fingerprint, place: d.where.place, reason: d.where.reason, machine: d.where.machine });
  if (!runs(d)) throw new PressError(409, d.undo?.back || d.where.reason || 'the commands cannot run in any place the engine has', 'nowhere', { place: d.where.place, reason: d.undo?.back || d.where.reason });
  const last = runOf(db, ticket, round);
  if (isActive(keyOf(ticket, round)) || (last && OPEN.includes(last.state))) return { started: false, busy: true, state: last?.state ?? 'running' };
  if (last?.state === 'done') return { started: false, done: true, state: 'done' };
  const again = last && RESUME.includes(last.state) && last.fingerprint === d.fingerprint;
  const now = (deps.now ?? Date.now)();
  const fresh = d.where.steps.map(s => ({ command: s.command, state: 'pending' }));
  const steps = again ? last.steps.map(s => (s.state === 'done' ? s : { command: s.command, state: 'pending' })) : fresh;
  const waiting = !d.runnable;
  // A command that cannot be undone: the first press runs only the steps before the first such command, then the card asks again. Only a second press
  // on an asking card, for the very command it asked about, is good for that one command and for 10 minutes.
  let window = { from: 0, to: steps.length }, approved = null, asking = false;
  if (d.undo) {
    const loss = new Set(d.undo.losses.map(l => l.index)), pending = steps.map((s, i) => (s.state === 'done' ? -1 : i)).filter(i => i >= 0);
    const next = pending.find(i => loss.has(i)) ?? null;
    const sure = confirm === true && again && last.state === 'asking' && next !== null && last.next === next;
    if (sure) { window = { from: next, to: pending.find(i => i > next && loss.has(i)) ?? steps.length }; approved = { index: next, until: now + ASK_MS }; }
    else { window = { from: 0, to: next ?? steps.length }; asking = next !== null && !pending.some(i => i < next); }
  }
  const rec = { ticket, round, state: asking ? 'asking' : waiting ? 'waiting' : 'running', fingerprint: d.fingerprint, canon: d.canon, machine: d.where.machine ?? null, folder: d.canon.folder, steps, pressedAt: now, window, approved, ...(asking ? { next: window.to } : {}), ...(waiting ? { waitingSince: now, reason: d.where.reason } : {}) };
  // A second press at the same moment finds this row taken, and starts nothing.
  if (!put(db, rec)) return { started: false, busy: true, state: 'running' };
  return { started: true, state: rec.state, done: waiting || asking ? Promise.resolve() : execute(db, ticket, round, deps) };
}

// ---- the run
async function execute(db, ticket, round, deps) {
  const key = keyOf(ticket, round), mine = beginRun(key);
  if (!mine) return;
  let rec = runOf(db, ticket, round);
  const seen = new Map(); // step index -> { code, output } of the step that ran
  const send = async (i, signal) => {
    const d = decide(db.openQuestion(ticket)?.body, deps), cmd = rec.canon.commands[i];
    const idleMs = deps.idleMs ?? IDLE_MS;
    if (!rec.machine || rec.machine === deps.env?.().self || !d.remote) {
      const argv = deps.argvFor?.(cmd) ?? argvOf(cmd);
      return runStep({ argv, cwd: d.folder ?? deps.cwd ?? undefined, env: childEnv(deps.hostEnv ?? process.env), idleMs, promptMs: deps.promptMs, tick: deps.tick, signal, clean: t => scrub(t, [], 0) });
    }
    const to = deps.receivers?.(rec.machine);
    if (!to) throw new Fail('machine', `The machine "${rec.machine}" has no receiver the engine can send a run to.`);
    const press = signPress(to.token, { ticket, round, fingerprint: rec.fingerprint, at: (deps.now ?? Date.now)() });
    let r;
    try {
      r = await (deps.fetch ?? fetch)(`${to.url.replace(/\/$/, '')}/command`, { method: 'POST', signal, headers: { authorization: `Bearer ${to.token}`, 'content-type': 'application/json', 'x-protocol-version': '1' }, body: JSON.stringify({ press, canon: rec.canon, n: i, idleMs }) });
    } catch (e) {
      if (signal.aborted) return { code: null, output: '', reason: 'stopped by the owner', stopped: true };
      throw new Fail(String(i), `The machine "${rec.machine}" could not be reached: ${scrub(e?.message ?? e)}`);
    }
    const j = await r.json().catch(() => ({}));
    if (r.status !== 200) throw new Fail(String(i), `The machine "${rec.machine}" refused the step: ${scrub(j.error ?? `answer ${r.status}`)}`);
    return { code: j.code ?? null, output: scrub(j.output, [], 0), ...(j.reason ? { reason: j.reason } : {}), ...(j.stopped ? { stopped: true } : {}) };
  };
  const steps = rec.steps.map((s, i) => ({ id: String(i), run: async () => {
    const r = await send(i, mine.signal);
    seen.set(i, r);
    if (r.stopped) throw new Fail('stopped', 'the owner stopped the run');
    if (r.code !== 0) return { failed: r.reason ?? `exited with code ${r.code}` };
  } }));
  // The window of this press: the steps before the first command that cannot be undone, or the one command the second press approved and what follows it.
  const win = rec.window ?? { from: 0, to: rec.steps.length };
  const chosen = steps.filter((s, i) => i >= win.from && i < win.to);
  // The copy is checked, with a check of the fixed list, before the loss starts.
  const copyCheck = rec.approved && rec.canon.loss?.check ? [{ id: 'check', run: async () => {
    const cmd = rec.canon.loss.check, dd = decide(db.openQuestion(ticket)?.body, deps);
    const r = await runStep({ argv: deps.argvFor?.(cmd) ?? argvOf(cmd), cwd: dd.folder ?? deps.cwd ?? undefined, env: childEnv(deps.hostEnv ?? process.env), idleMs: deps.idleMs ?? IDLE_MS, promptMs: deps.promptMs, tick: deps.tick, signal: mine.signal, clean: t => scrub(t, [], 0) });
    if (r.stopped) throw new Fail('stopped', 'the owner stopped the run');
    if (r.code !== 0) return { failed: `The check of the copy failed (${r.reason ?? `exit code ${r.code}`}), so the command that loses work did not start.` };
  } }] : [];
  try {
    const result = await runSteps({
      steps: [...copyCheck, ...chosen], signal: mine.signal,
      isDone: id => id !== 'check' && rec.steps[Number(id)].state === 'done',
      // Before every step: the card must still be the one the owner pressed.
      before: async step => {
        const q = db.openQuestion(ticket);
        if (!q || q.round !== round) throw new Fail('changed', 'The question is no longer open.');
        const d = decide(q.body, deps);
        if (d.fingerprint !== rec.fingerprint) throw new Fail('changed', 'The commands, their needs, the machine, the folder or the script changed since you pressed Run. The card is drawn again.');
        if (!runs(d) || !d.runnable) throw new Fail('changed', d.where.reason || 'The place of the commands changed.');
        // A command that cannot be undone starts only inside the approval of the second press, for that command, within 10 minutes.
        const i = Number(step.id), ap = rec.approved;
        if (step.id !== 'check' && d.undo?.losses.some(l => l.index === i) && !(ap && ap.index === i && (deps.now ?? Date.now)() <= ap.until)) throw new Fail('asking', 'The command can lose work you cannot get back, and no press covers it now. The card asks again.');
      },
      begin: step => { if (step.id === 'check') return; rec = change(db, rec, { state: 'running', steps: stepsOf(rec, Number(step.id), { state: 'running', at: (deps.now ?? Date.now)() }) }); },
      finish: step => { if (step.id === 'check') return; const i = Number(step.id), r = seen.get(i); rec = change(db, rec, { steps: stepsOf(rec, i, { state: 'done', code: r.code, output: r.output }) }); },
      fail: (step, reason, e) => {
        const i = Number(step.id), r = seen.get(i), at = e instanceof Fail ? e.step : step.id;
        if (step.id === 'check' && at !== 'stopped') { rec = change(db, rec, { state: 'failed', reason, approved: null }); return; }
        if (at === 'asking') { rec = change(db, rec, { state: 'asking', reason, approved: null, next: i, steps: rec.steps.map(s => (s.state === 'running' ? { ...s, state: 'pending' } : s)) }); return; }
        if (at === 'changed') { rec = change(db, rec, { state: 'changed', reason, steps: rec.steps.map(s => (s.state === 'running' ? { ...s, state: 'pending' } : s)) }); return; }
        const stopped = at === 'stopped';
        rec = change(db, rec, { state: stopped ? 'stopped' : 'failed', reason, approved: null, steps: stepsOf(rec, i, { state: stopped ? 'stopped' : 'failed', ...(r ? { code: r.code, output: r.output } : {}), reason }) });
      },
      stopText: 'the owner stopped the run',
    });
    if (result.ok && win.to < rec.steps.length) {
      // The window ended at a command that cannot be undone: the card asks again, and nothing of the loss has started.
      rec = change(db, rec, { state: 'asking', reason: null, approved: null, next: win.to });
    } else if (result.ok) {
      rec = change(db, rec, { state: 'done', closed: true });
      // The question closes with an answer that says the run finished, and the ticket goes on with the output. The build is not asked "did you run it".
      answer(db, ticket, { round, text: finishedText(rec) });
    }
    return result;
  } finally { endRun(key); }
}

export const finishedText = rec => `The owner pressed Run and the engine ran the commands. The run finished: every command succeeded.\n${rec.steps.map((s, i) => `Step ${i + 1}: ${s.command}${s.output ? `\n${tail(s.output)}` : ''}`).join('\n')}`;
const tail = t => (t.length > GAP ? `...${t.slice(-GAP)}` : t).trimEnd();

// ---- stop, cancel
// Stop ends the process and all it started. A waiting run is cancelled. true when something was stopped.
export function stop(db, ticket, round) {
  if (stopRun(keyOf(ticket, round))) return true;
  return cancel(db, ticket, round);
}
// The owner cancels a run that waits for its machine.
export function cancel(db, ticket, round) {
  const rec = runOf(db, ticket, round);
  if (rec?.state !== 'waiting') return false;
  change(db, rec, { state: 'canceled', reason: 'The owner cancelled the run while it waited.' });
  return true;
}

// ---- the engine's restart and its clock
// A run that said running when the engine died: its running step is unknown, and nothing runs it again without the owner's press.
export function recover(db) {
  const seen = new Set(), out = [];
  for (const e of db.keyed(`${KIND}:`)) {
    const k = `${e.body.ticket}#${e.body.round}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const rec = runOf(db, e.body.ticket, e.body.round);
    if (rec?.state !== 'running' || isActive(keyOf(rec.ticket, rec.round))) continue;
    out.push(change(db, rec, { state: 'unknown', approved: null, reason: 'The engine restarted while a step ran. It may have finished. Press Try again to run it again from that step.', steps: rec.steps.map(s => (s.state === 'running' ? { ...s, state: 'unknown' } : s)) }));
  }
  return out;
}

// The runs that wait for their machine: asked again by the clock. After 24 hours the card asks again. The place is decided again before the run
// starts; when the card changed meanwhile it is drawn again. A run starts once: its row says running before its first step.
export function tickWaiting(db, deps) {
  const now = (deps.now ?? Date.now)(), seen = new Set(), started = [];
  for (const e of db.keyed(`${KIND}:`)) {
    const k = keyOf(e.body.ticket, e.body.round);
    if (seen.has(k)) continue;
    seen.add(k);
    const rec = runOf(db, e.body.ticket, e.body.round);
    if (rec?.state !== 'waiting' || isActive(k)) continue;
    const q = db.openQuestion(rec.ticket);
    if (!q || q.round !== rec.round) { change(db, rec, { state: 'canceled', reason: 'The question is no longer open.' }); continue; }
    if (now - rec.waitingSince >= WAIT_MS) { change(db, rec, { state: 'expired', reason: 'The machine did not come back in 24 hours. The card asks again.' }); continue; }
    const d = decide(q.body, deps);
    if (d.fingerprint !== rec.fingerprint) { change(db, rec, { state: 'changed', reason: 'The card changed while the run waited. It is drawn again.' }); continue; }
    if (!d.where.runnable) continue;
    change(db, rec, { state: 'running', reason: null });
    started.push(execute(db, rec.ticket, rec.round, deps));
  }
  return started;
}
