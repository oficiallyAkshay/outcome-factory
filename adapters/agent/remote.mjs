// Remote slots: an agent step that runs on another machine through one command the person plugs in (adapters.agent.remoteSlots).
// The command is a job runner with this shape (poolshark's `run --repo --branch` is one):
//   <cmd...> run --kind judgment --repo <name> --branch <branch> --timeout <minutes> [--permission-mode <mode>] [--model <id>] [--caller <id>] [--host <address>]
//     --needs design: the step is design work (sent only with adapters.agent.configRepos set); a machine that is behind on a config
//     repository design needs refuses it before taking it, with a text that starts "config-behind:" (./cells.mjs configMoveOn).
//     --host: a burst cell's address (adapters/agent/railway.mjs): the job runs on that cell, not on the production host.
//     the prompt on stdin, the agent's answer on stdout. It works in its own fresh checkout of <branch> and pushes only that branch:
//     a brief that names a push to any other branch is a call it does not accept.
//     Exit 0: done. Exit 2, 3 or 10: the job was not taken (a call the command does not accept, no room or no reach, a refusal).
//     Exit 2 is the same answer to the same call: the step runs on this machine, and the ticket's later runs may go there.
//     Any other code: the job failed.
//     A stderr line "job <id> is queued" or "job <id> is running" names the job.
//     --steps (see stepsOf): each step the agent there takes is one stderr line "[<name>] step <text>" or "step <text>", for the card.
//     A command that refuses --steps or --caller as an unknown argument (exit 2) gets the same job again without it (remoteCall).
//     --address <owner/name>: the repository's GitHub address, which the machine clones. Only the cell client gets it (takesAddress,
//     src/burst.mjs). A command that refuses it gets the same job again without it, as for --steps.
//   <cmd...> cancel <id>
//     stops that job on the other machine. Its answer, or that of `status <id>`, says "saved <commit>" or "nothing to save" once the
//     job has ended. OF_WAIT_MS in its environment is how long the engine waits for the answer.
//   <cmd...> sheet [--host <address>]
//     prints one JSON line: what that machine can host, the fields of checkSheet (src/needs.mjs): os, repos (the names the command
//     uses), minutes, browser, board, rewrite, vault, build. --host names a burst cell, as for run. A command that does not know
//     the verb exits with another code than 0 or prints no JSON line: the engine then composes a sheet (src/sheets.mjs).
// The engine keeps the ticket's branch on the remote before the step and fast-forwards its own worktree after it, so every later
// step (the checks, the push, the pull request) reads the work as if the agent had run here.
import { PAGE } from './carried.mjs';
import { write } from '../../src/github-write.mjs';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { guardedReader, mask, remember } from '../../src/secrets.mjs';
import { burstOf, CELL_CLIENT, addressOf, takesAddress, cellCmd } from '../../src/burst.mjs';
import { hasOf, repoNeedsOf, lacking, PLACES, BROWSER_NEED } from '../../src/needs.mjs';
import { RUN_FOLDERS, REPORT_FOLDER } from '../../src/documents.mjs';
import { BOARD_NAME, BOARD_EMAIL } from './worktree.mjs';

export const PLACE = 'place:'; // place:<run id> = the host's place mark (adapters/hosts.mjs): the run's agent steps go to the other machine
export const PACKTRY = 'packtry:', PACK_TRIES = 3; // packtry:<run id> = how many times in a row the rule files of its step could not be built (./cli.mjs)
export const REWRITE_WHY = 'its branch is rewritten, and the other machine cannot push that';
export const LEFT = 'left:'; // left:<run id> = why work of the run is only on the other machine (a commit or edit its step did not push): the run keeps its place there (./cli.mjs handBack)
export const DOWN = 'remote:down'; // until this time (ms) no new run is placed there: its last job was not taken, or its jobs keep failing alike
export const DOWN_FULL = 'remote:down:full'; // { until, words }: the hold that ends at `until` is for a full machine, not one that is down
export const FULL_SEC = 30; // how long a machine whose job service is at capacity gets no new run
export const AT_CAPACITY = /the job service is at capacity/i; // the job command's words for that refusal (cell/client.mjs)
export const DOWN_WHY = 'remote:down:why'; // the reason line of that hold: what the command gave for that job, or the words of the failures (GET /api/cells remoteDownReason)
// The job receiver of this machine (remoteSlots.receiver, cell/mac.mjs): a step of a run in a local slot goes to it instead of being
// started by the engine. The slot stays a local one: nothing here places a run.
export const RECEIVER = 'receiver'; // the name of its jobs in the records of a stop and of a job with no answer (./cli.mjs runnerOf)
export const DIRECT = 'direct:'; // direct:<run id> = why the later steps of the run are started by the engine itself: a job of it failed there
export const RECEIVER_DOWN = 'receiver:down'; // until this time (ms) no step goes to it: it did not take the last job
export const FAILS = 'remote:fails'; // { words, n }: the jobs that failed there in a row with the same words (./cells.mjs farFailed)
export const FAILS_IN_ROW = 3; // that many equal failures in a row: no new run is placed there for remoteSlots.downSec
export const NOT_TAKEN = new Set([2, 3, 10]); // the command's exit codes for a job that never started: a call it does not accept, no room, a refusal
// The job service there answered the job itself with a refusal (a repository it does not hold, a prompt too large): the job never
// started, and the same job is refused again, so it is a refused call (as exit 2), though the command exits 1 (live, 2026-12-22).
const REJECTED = /the job service rejected the job/i;
// The job service stopped the job at its limit: the command's reason line is "timed out", alone or before what it says of the job's
// commits (exit 1). The same step there would be stopped again at the same minute, with its checkout removed.
const LIMIT_HIT = /(?:^|[:\]] ?)timed out(?:;|$)/i;
// The job runner's report of the lane it picked ("[name] lane=remote account=service model=default cost=not reported"): no reason.
// It comes first, so it took the card's whole reason line (live, 2026-12-22); it is left out of the reason when another line follows.
const LANE_LINE = /^(?:\[[^\]\s]+\] )?lane=\S+ account=\S+ model=\S+ cost=/;
// A warning of the Node runtime ("(node:123) [CODE] Warning: ...", and its "(Use `node --trace-warnings ...`" hint) is never the job
// runner's reason: it came first and took the card's line and the alarm's (live, 2026-12-23).
const NODE_WARNING = /^\(node:\d+\) |^\(Use `node --trace-warnings/;
// A job runner with no lane names each lane it tried, the job service there last ("lane=none reason=credit: ...; pool: ...; remote
// service: unavailable (the job service is unreachable (ECONNREFUSED))"): that part is why the other machine took no job, so it
// comes first, inside the card's 120 characters (live, 2026-12-23: the card showed only the lanes before it).
// A runner with no remote service part names the job service in its last lane ("...; pool: a --repo job runs only through the job
// service, which this machine does not reach"): that lane comes first instead (a copy engine with a closed address, 2026-12-22).
const SERVICE_PART = /(?:reason=|;\s*)remote service: (.+)$/, LAST_LANE = /;\s*([^;]+)$/;
const serviceFirst = l => {
  const m = SERVICE_PART.exec(l) ?? (/lane=none reason=/.test(l) ? LAST_LANE.exec(l) : null);
  if (!m) return l;
  const head = l.slice(0, m.index + (m[0].startsWith('reason=') ? 'reason='.length : 0)).replace(/[;\s]+$/, '');
  return `${m[1].replace(/^unavailable \((.*)\)$/, '$1')}; ${head}`;
};
// Exit 5: no answer came after the request left, so the job may run there. The job runner keeps that answer for 24 hours and gives
// it again, sending nothing, to the same request (live, 2026-12-22: "an identical request settled"), so the same step there cannot run.
export const SETTLED = 5;
// The refusal of a job runner whose logins have no room ("... pool: account 1 has no headroom (5-hour 0%, 7-day 98%); pool: no account
// has room"): the cells share the logins, so it says nothing of the one cell that refused. A reset time in the words ("resets at <ISO
// time>") ends the hold then.
export const NO_ROOM = /no lane with room|no account has room|has no headroom/i;
export const resetOf = text => { const t = Date.parse(/resets? (?:at|on) (\d{4}-\d\d-\d\d[T ][0-9:.]+(?:Z|[+-]\d\d:?\d\d)?)/i.exec(String(text ?? ''))?.[1] ?? ''); return Number.isFinite(t) ? t : null; };
const KEEP = 4 * 1024 * 1024;
// The job command names itself before its lines ('[cell] ', '[poolshark] ', '[runner] ': STEP_LINE reads the same); any name is read.
export const BROWSER_LINES = /^\[[^\]\s]+\] browser-lines (\[.*\])\s*$/;
export const SESSION_LINE = /^\[[^\]\s]+\] session (\{.*\})\s*$/; // the agent session the job ran in: { id, resumed?, why? } (cell/client.mjs)
export const HELPER_LINES = /^\[[^\]\s]+\] helpers (\[.*\])\s*$/; // how each helper of the job's step ended (cell/client.mjs)
const JOB_LINE = /\bjob ([A-Za-z0-9_-]{6,64}) is (queued|running)\b/;
const STEP_LINE = /^(?:\[[^\]\s]+\] )?step (\S.*)$/; // with --steps: what the agent there does now, after the command's own "[<name>] " when it writes one
// A push the remote refused (not a fast-forward, a hook): the fault of that ticket's branch, never of either machine.
export const PUSH_BEHIND = /tip of your current branch is behind|branch tip is behind its remote/i;
export const PUSH_REFUSED = /! \[(?:remote )?rejected\]|failed to push some refs|Updates were rejected/i;

const finite = v => typeof v === 'number' && Number.isFinite(v);

// The settings as the engine uses them, or null when there are none. 0 slots are still settings: the other machine takes no run, and
// the local limit and the burst cells stay in force. Read as none, 0 took every limit off this machine: 15 waiting runs went on here at
// once in two minutes, beside a local limit of 1 (live, 2026-12-25).
export function remoteOf(r) {
  if (!r || !Array.isArray(r.cmd) || !r.cmd.length || !(r.slots >= 0)) return null;
  return { cmd: r.cmd.map(String), slots: r.slots, repos: r.repos ?? [], ...(Array.isArray(r.railwayOnly) && r.railwayOnly.length && { railwayOnly: r.railwayOnly.map(String) }), timeoutMin: r.timeoutMin ?? 120, ...(r.timeoutMin === null && { noLimit: true }), downSec: r.downSec ?? 300, ...(Array.isArray(r.receiver?.cmd) && r.receiver.cmd.length && { receiver: r.receiver.cmd.map(String) }), ...(finite(r.stopWaitSec) && r.stopWaitSec > 0 && { stopWaitMs: r.stopWaitSec * 1000 }), ...(r.home && { home: String(r.home) }), ...(r.homeDir && { homeDir: String(r.homeDir) }), ...(Array.isArray(r.files) && r.files.length && { files: r.files.map(String) }), ...(stepsOf(r) && { steps: true }), ...guardOf(r.guard), has: hasOf(r), repoNeeds: repoNeedsOf(r) };
}

// Where each repository may go: `far` with two lists of repository keys, `repos` for the other machine and `cellRepos` for a cell.
// A machine whose command takes an address (takesAddress) may get every repository of `repos` (adapters.repos) with a GitHub address:
// the machine's GitHub token is the only limit, and the settings' own list is not read. Any other command keeps that list
// (remoteSlots.repos), since it has its own. byAddress says which rule each side has.
export function reachOf(far, repos, burst) {
  if (!far || !repos) return far;
  const byAddress = { other: takesAddress(far.cmd), cells: takesAddress(cellCmd(burst, far.cmd)) };
  const known = Object.keys(repos).filter(k => addressOf(repos[k]?.github)), { home, ...rest } = far;
  return { ...rest, repos: byAddress.other ? known : far.repos, cellRepos: byAddress.cells ? known : far.repos, byAddress, repoNeeds: repoNeedsOf(far, repos), ...(home && (!byAddress.other || known.includes(home)) && { home }) };
}

// The command and environment of a call to a burst cell (--host, or about a job sent there): burst.cmd (src/burst.mjs), else the
// remote command; burst.railway.cellToken is read from the vault, or from the macOS login Keychain ({ keychain }), held in this process, masked, and given to the command only, as
// CELL_TOKEN. A cell keeps the command its jobs were sent with, across a change of the settings either way: ref is what the cell runs, a
// cell version (2 or 5.2.0: cell/client.mjs) or a commit (it was built by an upload: the remote command, as before). With neither set this is the remote command with the engine's environment. own: burst's command is in use.
const CELL_TOKENS = new WeakMap(); // by the burst settings, which every agent of the engine shares
async function keychainToken({ service, account }, run) {
  // A failed read gives its command's words only, never its output.
  const out = await run('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w'], { timeout: 30_000 })
    .catch(e => { throw Object.assign(new Error(`Keychain read refused: ${service} / ${account}: ${mask(String(e.message ?? e)).slice(0, 200)}`), { kind: 'fatal' }); });
  const token = String(out).replace(/\r?\n$/, '');
  if (token.length < 4) throw Object.assign(new Error(`Keychain read refused: ${service} / ${account} gave a value too short to mask`), { kind: 'fatal' });
  remember(token);
  return token;
}
export function cellRunner({ burst, vaults = [], reader, keychainRun }) {
  let set;
  return async (far, ref_ = null) => {
    set ??= burst ? burstOf(burst, 0) : {}; // 0: a past endsAt never stops a call about a job
    const ref = set.railway?.cellToken;
    const kind = burst?.cmd != null || ref_ == null ? null : /^\d+(\.\d+\.\d+)?$/.test(ref_) ? 'image' : 'upload'; // a burst.cmd of the owner's own serves every cell
    if (kind === 'upload' || (!set.cmd && !ref)) return { cmd: far.cmd, env: process.env, own: false };
    let token = ref && CELL_TOKENS.get(burst);
    if (ref && !token) CELL_TOKENS.set(burst, token = ref.keychain ? await keychainToken(ref.keychain, keychainRun) : await guardedReader([{ env: 'CELL_TOKEN', ...ref }], vaults, reader)(ref));
    return { cmd: kind === 'image' ? [process.execPath, CELL_CLIENT] : set.cmd ?? far.cmd, env: { ...process.env, ...(token && { CELL_TOKEN: token }) }, own: kind === 'image' || !!set.cmd };
  };
}

// The live step lines (--steps): on by default, as the load guard is, for every job runner but poolshark, which does not take the
// flag; `steps: false` turns them off, `steps: true` turns them on for poolshark too.
const NO_STEPS = new Set(['poolshark']);
const runnerName = cmd => basename(String(cmd[0])).replace(/\.(c|m)?js$/, '');
export function stepsOf(r) {
  if (typeof r.steps === 'boolean') return r.steps;
  return !NO_STEPS.has(runnerName(r.cmd));
}
// Is this job runner Pool Shark? Its jobs pick a login first: the card names it until the agent's session begins (onSession).
export const isPoolShark = cmd => runnerName(cmd) === 'poolshark';

// The load guard on the other machine (src/place.mjs remoteHold): the documented limits when the settings name none; false or an
// object with no limit in it turns it off. It holds nothing without a meters.remote source.
export const LOAD_GUARD = { loadPerCore: 1.5, freeRatio: 0.1 };
function guardOf(g = LOAD_GUARD) {
  const out = g && typeof g === 'object' ? { ...(finite(g.loadPerCore) && { loadPerCore: g.loadPerCore }), ...(finite(g.freeRatio) && { freeRatio: g.freeRatio }) } : {};
  return Object.keys(out).length ? { guard: out } : {};
}

// How the agent of a step says what this place lacks: the engine then runs the step at a place that has it and asks nobody. The names are
// those of the settings; '' for a step on this machine when no other place has more. `browser`: the job names an app, so its browser is proven
// by code before its agent starts (a place that cannot start one refuses the job), and no place is said to lack it.
// A machine whose sheet says it reaches the live engine: its jobs hold the address and a token (cell/receiver/index.mjs engineEnv).
export const ENGINE_LINK = 'This machine reaches the live engine: its address is in $OF_ENGINE_ADDRESS and every call takes the header "Authorization: Bearer $OF_ENGINE_TOKEN" (the routes are in docs/api.md of the engine repository). A read of live data through it is no need of another machine. Never print the token. ' +
  'The engine restarts often and is back within 5 minutes: an answer 502, 503 or 504 ("engine away"), a refused connection or no answer means wait, never that this machine lacks the engine. Make each read with `curl --max-time 20 --retry 60 --retry-delay 5 --retry-max-time 330 --retry-connrefused`, and give that command 6 minutes. ' +
  'Before you send a write again, read whether the first one was taken. When the engine is still away after that, commit your work and end blocked with "needs": ["engine"]: the step waits on this machine and goes on here.\n';
// A machine whose sheet says it has the board data: its jobs are told where the copy is (cell/receiver/index.mjs boardEnv).
export const BOARD_COPY = 'This machine has a copy of the board database: its file is in $OF_BOARD_COPY. Open it read only. It is as old as the time of the file: read what must be live from the engine.\n';
export function needsNote(far, place, browser = false) {
  const has = far?.has ?? hasOf(), more = [...new Set(Object.keys(PLACES).filter(p => p !== place).flatMap(p => has[p]))].filter(n => lacking({ has }, place, [n]).length && !n.startsWith('repo:') && !(browser && n === BROWSER_NEED));
  if (place === 'here' && !more.length) return '';
  return `This machine has: ${has[place].filter(n => !n.startsWith('repo:')).join(', ') || 'no special thing'}. Another machine has, and this one lacks: ${more.join(', ') || 'nothing that is listed'}. ` +
    'When the step cannot be done without a thing this machine lacks, end with status "blocked", "needs": a list of short names, for example ["' + (browser ? 'desktop-app' : BROWSER_NEED) + '"], and the reason in "result", never a question to the owner: the engine runs the step on a machine that has it. ' +
    'Name a need only from that list: "engine" is the live engine, "desktop-app" an app to build or open, "long-run" more time than the limit. Never make up a name; a name off the list is refused. ' +
    'A passing fault is no need of a machine: when the push screen does not answer, GitHub or the network refuses for a while (a rate limit, a network fault) or a sign-in lapses, end blocked with no "needs" and say the fault in "result": the step then waits and runs again. ' +
    'The last look of a build at the live system is no such need: end done and give it in "leftOut" with the state "live", and the engine makes it on its own machine after the merge. ' +
    'A headless browser is no such thing: a step that needs no sign-in uses one here.\n' +
    (place !== 'here' && has[place].includes('board-data') ? BOARD_COPY : '') +
    (place !== 'here' && has[place].includes('engine') ? ENGINE_LINK : '');
}

// A run with no repository of its own pushes nothing, so no picture comes back from it.
const NO_PICTURES = 'A picture does not come back from this machine: when the step needs a screenshot, end blocked with "needs": ["pictures"] as above.\n';

// What the agent on the other machine must know: its checkout is not the engine's, so only what it pushes comes back.
// Its RESULT line names its last commit: the engine checks that the branch it fetches back holds it (adapters/agent/cli.mjs).
// Every push it is told of goes to the ticket branch alone: a job runner refuses a brief that names any other.
// The branch may move while the job runs (live, 2026-12-22: five refused pushes in a row), so the push puts the job's commits on
// top of the branch as it is then; a conflict comes back typed ("conflict"), and the run goes back to its build here (./cli.mjs).
// The limit, in whole minutes, of one job there: the step's own limit, never more than the longest job the other machine takes
// (remoteSlots.timeoutMin); a step with no limit of its own gets that longest job. The command gets it (--timeout), the agent there is
// told it (remoteNote), and the job service stops the job at it: one number on both sides.
// How long after a job's limit the engine still waits for its answer: the job service stops it there, saves its edits and pushes.
export const REMOTE_GRACE = 3 * 60_000;
// A null timeoutMin is a machine with no limit of its own (the engine's own Mac): the step's limit stands, and a step with none gets
// NO_LIMIT_MIN, the longest job the receiver of that machine takes (cell/receiver/lib.mjs OWN_MAX_TIMEOUT_MINUTES).
export const NO_LIMIT_MIN = 24 * 60;
export const jobMinutes = (timeoutMs, timeoutMin = 120) => timeoutMin === null
  ? Math.max(1, Math.min(NO_LIMIT_MIN, Math.ceil((timeoutMs || NO_LIMIT_MIN * 60_000) / 60_000)))
  : Math.max(1, Math.min(timeoutMin, Math.ceil((timeoutMs || timeoutMin * 60_000) / 60_000)));
// A job that is stopped at its limit loses its checkout, and with it the edits no commit holds (live, 2026-12-22: two jobs in a row
// were stopped at 60 minutes, and the second left nothing on the branch). So the agent there starts a saver first: SAVE_LEAD before
// the stop (half the job, when the job is shorter than twice that) it commits every edit as one commit with the message
// UNFINISHED_MARK and pushes it to the ticket branch, the one push a job runner takes. It skips the commit hooks (a check there
// would refuse half-done work, and the commit never stays), never the push's. The engine takes that commit out of the branch
// again (dropUnfinished), so the next try, here, goes on from its edits.
// The saver counts from the start of the job, not from its own: the checkout is made when the job starts, so the age of a file
// git wrote then and never again (.git itself in a worktree, .git/description in a clone) is the time the job has run. An agent
// that starts the saver late still saves at the same minute, and one that starts it after that minute saves at once. A checkout
// older than the job's limit is not this job's (a folder that was used again): the saver then counts from its own start.
// The commit is the board's own (worktree.mjs BOARD_NAME): a checkout with no git identity (a burst cell) refuses a commit
// without one, and the saver then saved nothing; and the identity of that machine never reaches the remote. It leaves out the
// run's own notes and reports (.proof/, .report/): a checkout there may not hide them from git as a run's worktree does, they are
// never committed, and a commit that was pushed once stays readable on the remote after it left the branch.
export const UNFINISHED_MARK = 'of: unfinished';
const SAVE_LEAD = 240; // seconds
export const saveLead = minutes => Math.min(SAVE_LEAD, minutes * 30);
const saveWait = (wait, lead) => `f=.git; [ -d .git ] && f=.git/description; s=$(( $(date -r $f +%s 2>/dev/null || date +%s) + ${wait} - $(date +%s) )); [ $s -gt ${wait} ] && s=${wait}; [ $s -lt -${lead} ] && s=${wait}; [ $s -lt 0 ] && s=0; sleep $s`;
export const SAVE_EDITS = (branch, minutes) => `nohup sh -c '${saveWait(minutes * 60 - saveLead(minutes), saveLead(minutes))}; git add -A -- . ${RUN_FOLDERS.map(f => `":!${f}"`).join(' ')}; GIT_AUTHOR_NAME="${BOARD_NAME}" GIT_AUTHOR_EMAIL=${BOARD_EMAIL} GIT_COMMITTER_NAME="${BOARD_NAME}" GIT_COMMITTER_EMAIL=${BOARD_EMAIL} git commit -q --no-verify -m "${UNFINISHED_MARK}"; git push -q origin HEAD:${branch} ;' >/dev/null 2>&1 &`;
const limitNote = (branch, minutes) => (minutes ? ` This job is stopped ${minutes} minutes after it starts, and its checkout is removed then. Before any other work, start this command in the checkout's top folder and leave it running: \`${SAVE_EDITS(branch, minutes)}\`. Shortly before the stop it saves the edits that no commit holds as one commit "${UNFINISHED_MARK}" on the branch, and the next run goes on from them; what you change after that is lost unless you commit and push it. When that commit is already there as you finish, leave it: commit and push on top of it as before, and the engine takes it out of the branch. Still commit and push after each part of the work, with the first command, so a job that is stopped goes on from what the branch holds.` : '');
// Takes every saver's commit (one parent, the message UNFINISHED_MARK) out of `from..HEAD` in the worktree `dir`, on the
// first-parent line: a job that was stopped leaves one on top, and a job that finished after its saver ran leaves one under its
// own commits. Each commit after one is written again on the commit before it, with the same files, author, date and message (a
// graft), so no later commit and no pull request shows the saver's. The branch on the remote moves to the new tip only while it
// still holds the old one; then the worktree follows, and the edits of a saver's commit that no later commit holds stay in it
// with no commit, as a step stopped here leaves them. Returns null when there is none or the remote moved, else
// { tip, edits, now }: the new tip, whether such edits are left, and now(id) = the commit that stands for the old commit `id`.
export async function dropUnfinished(git, dir, from, { remote = 'origin', branch, limiter }) {
  const g = (...a) => git(['-C', dir, ...a]).then(o => String(o).trim());
  const tip = await g('rev-parse', 'HEAD');
  if (!from || tip === from) return null;
  const rows = (await g('log', '--first-parent', '--reverse', '--format=%H%x00%P%x00%s', `${from}..${tip}`)).split('\n').filter(Boolean).map(l => l.split('\0'));
  const savers = new Set(rows.filter(([, p, s]) => s === UNFINISHED_MARK && p.trim() && !p.trim().includes(' ')).map(([id]) => id));
  if (!savers.size) return null;
  const map = new Map();
  for (const [id, p] of rows) {
    const parents = p.trim().split(' ').filter(Boolean), next = parents.map(x => map.get(x) ?? x);
    if (savers.has(id)) { map.set(id, next[0]); continue; }
    if (next.every((x, i) => x === parents[i])) continue;
    try { await g('replace', '-f', '--graft', id, ...next); map.set(id, await g('rev-parse', `refs/replace/${id}`)); }
    finally { await g('replace', '-d', id).catch(() => {}); }
  }
  const to = map.get(tip) ?? tip;
  if (!await write(limiter, 'git.push', `push:${dir}:${branch}:${tip}`, () => g('push', '-q', `--force-with-lease=refs/heads/${branch}:${tip}`, remote, `${to}:refs/heads/${branch}`)).then(() => true, () => false)) return null;
  await g('reset', '-q', to);
  return { tip: to, edits: await g('rev-parse', `${to}^{tree}`) !== await g('rev-parse', `${tip}^{tree}`), now: id => map.get(id) ?? id };
}
export const PUSH_WORK = branch => `git fetch origin ${branch} && git merge --no-edit origin/${branch} && git push origin HEAD:${branch}`;
export const remoteNote = (branch, minutes = 0, needs = needsNote(null, 'other'), pictures = picturesNote(branch)) => `\nYou run on another machine, in a fresh checkout of the branch ${branch}. Commit your work and push it with \`${PUSH_WORK(branch)}\` before you write the RESULT line: work that is not pushed is lost. The branch may have moved while you worked: that command merges it into your work. Never force a push and never drop a commit the branch holds. When that merge conflicts, run \`git merge --abort\` and end with status "failed" and "conflict": the conflicting files, the branch and both commits (yours and the branch's). A file outside the repository does not come back. Put the full id of your last commit in the RESULT line as "commit", or "commit": null when you made no commit. A push that is refused says why: fix that and push again; if you cannot, end failed with the reason.${limitNote(branch, minutes)}\n${needs}${pictures}`;

// The same for a run with no repository of its own: it works there in a checkout of the home repository and pushes nothing.
// What a build reads when the engine sends its step there again: its earlier job ended done with no "commit" field and the branch
// did not move, so the engine cannot tell a build with nothing to add from one whose work never left that machine (./cli.mjs farHeld).
export const commitNote = branch => `\nAn earlier job of this step ended done with no "commit" field in its RESULT line, and the branch ${branch} holds no new commit. The checkout of that job is gone: what it did not push is lost. Look at the branch as it is now. Do only what the ticket still lacks there, then commit and push it. End with "commit" in your RESULT line: the full id of your last commit, or null when the branch already holds all the work and you made no commit.`;
export const homeNote = (needs = needsNote(null, 'other')) => `\nYou run on another machine, in a checkout that is not yours to change: commit nothing and push nothing there. Your answer is the text you write, ending with the RESULT line.\n${needs}${NO_PICTURES}`;

// ---- Pictures --------------------------------------------------------------------------------------------------------------
// A picture the RESULT names (a build's screenshots, the picture of a choice or a finding) and a report it names (a file of .report/)
// is a file the agent never commits with its work. On the other machine it rides back as one last commit on the ticket branch, the
// one push a job runner takes, with the message PICTURES_MARK and nothing but those files in it (COMES_HOME is the one list of kinds). When the engine fetches the branch it lifts that commit off (liftPictures): the
// files go into the run's folder at the same paths, hidden from git there, and the branch on the remote goes back to the commit before
// it. The pull request never holds them.
export const PICTURE = /\.(?:png|jpe?g|gif|webp|svg)$/i;
export const COMES_HOME = path => PICTURE.test(path) || String(path).startsWith(`${REPORT_FOLDER}/`);
export const PICTURES_MARK = 'of: pictures';
// In place of picturesNote for a drawing, with helpers or without: the job service pushes what they and the agent drew.
export const HELPER_PICTURES = `The machine brings the folder ${REPORT_FOLDER}/design back by itself: commit nothing from it.\n`;
export const PICTURES_PUSH = branch => `git add -f -- <the paths> && git commit -q -m "${PICTURES_MARK}" && git push origin HEAD:${branch}`;
export const picturesNote = branch => `Pictures and reports: each picture your RESULT names (a screenshot, the picture of a choice or a finding) and each report it names (a file of .report/) is a file in your checkout, its path relative to the checkout's top folder. Never commit it with your work. ` +
  `After your work is pushed (when you land it in this step: only after the pull request says MERGED, so it never holds them) and before you write the RESULT line, commit all of them at once and push them, from the top folder, with this command (<the paths> is the list of their paths): \`${PICTURES_PUSH(branch)}\`. ` +
  `The engine takes that commit off the branch again. Your RESULT's "commit" is still the last commit of your work, before the pictures. A picture or a report that is not pushed this way does not come back.\n`;

// The pictures commit at `tip` of the fetched branch, or null when `tip` is no such commit: one parent, the message PICTURES_MARK,
// and only added or changed picture files (a screenshot taken again over one an earlier job pushed). Returns { parent, paths }.
export async function picturesCommit(git, dir, tip) {
  const [subject, parents = ''] = String(await git(['-C', dir, 'log', '-1', '--format=%s%x00%P', tip])).replace(/\n$/, '').split('\0');
  const parent = parents.trim().split(' ');
  if (subject !== PICTURES_MARK || parent.length !== 1 || !parent[0]) return null;
  const rows = String(await git(['-C', dir, 'diff-tree', '-r', '-z', '--no-renames', '--name-status', parent[0], tip])).split('\0').filter(Boolean);
  const paths = [];
  for (let i = 0; i < rows.length; i += 2) { if (!['A', 'M'].includes(rows[i]) || !COMES_HOME(rows[i + 1] ?? '')) return null; paths.push(rows[i + 1]); }
  return paths.length ? { parent: parent[0], paths } : null;
}

// Lifts the pictures commit `tip` (picturesCommit) off: its files go into the worktree `dir` at their paths, first added to the
// worktree's ignore list so no `git add` takes them. The caller then follows `parent` in place of `tip`. Running it twice does no harm.
// A folder of a drawing (.report/design/<screen>/ or the shared style) comes home whole: a file it holds here and not there was deleted
// there, and goes. Left here it would count as a change of the page, and every new picture would look too old. A commit without the page
// of a screen is no whole folder and removes nothing. The pictures (shots/) and today's screens (today/) are never touched.
export async function liftPictures(git, dir, tip, { parent, paths }) {
  const set = String(await git(['-C', dir, 'config', '--worktree', '--path', '--get', 'core.excludesFile']).catch(() => '')).trim();
  const file = set || resolve(dir, String(await git(['-C', dir, 'rev-parse', '--git-path', 'info/exclude'])).trim());
  const had = existsSync(file) ? new Set(readFileSync(file, 'utf8').split('\n')) : new Set();
  const lines = paths.map(p => `/${p.replace(/[\\*?[!#]/g, c => `\\${c}`)}`).filter(l => !had.has(l));
  if (lines.length) { mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, lines.map(l => `${l}\n`).join('')); }
  await git(['-C', dir, 'restore', `--source=${tip}`, '--worktree', '--', ...paths.map(p => `:(literal)${p}`)]);
  const top = `${REPORT_FOLDER}/design/`, names = async a => String(await git(['-C', dir, ...a])).split('\0').filter(Boolean);
  const drawn = [...new Set(paths.filter(p => p.startsWith(top)).map(p => p.slice(top.length).split('/')).filter(p => p.length > 1).map(p => p[0]))].filter(id => id !== 'shots' && id !== 'today');
  for (const at of drawn.map(id => `${top}${id}/`)) {
    const there = new Set(await names(['ls-tree', '-r', '-z', '--name-only', tip, '--', at]));
    if (at !== `${top}shared/` && !there.has(`${at}index.html`)) continue;
    // Untracked files only: git itself moves the others with the branch.
    for (const p of await names(['ls-files', '-z', '--others', '--', `:(literal)${at}`])) if (!there.has(p) && !p.endsWith('/')) rmSync(join(dir, p), { force: true });
  }
  return parent;
}

// The pictures and HTML pages of .report/ that the worktree holds hidden from git (a pictures commit lifted off the branch by
// liftPictures, or a file a step there brought home). A job on another machine checks out the branch, which never holds them, so
// they go along in a ref of the run (./carried.mjs), or the step that reads them (a review of the draw step's mocks) runs on this
// machine. Returns the paths, [] for none.
export async function hiddenPictures(git, dir) {
  if (!dir) return [];
  const out = String(await git(['-C', dir, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', '.', ':(exclude)node_modules', ':(exclude)**/node_modules', ':(exclude).proof']).catch(() => ''));
  // Every file of .report/design/ goes, so the next step has the whole drawing with its stylesheets and scripts. A picture lifted
  // to another folder (a draw step's .shots/) goes too: the ask step on another machine reads the sealed pictures there.
  return out.split('\0').filter(p => p && (PICTURE.test(p) || (p.startsWith(`${REPORT_FOLDER}/`) && (PAGE.test(p) || p.startsWith(`${REPORT_FOLDER}/design/`)))));
}

// A process outside the job's group and without its tag: when the job's process is gone (a cancel ends it with a kill that cannot
// be caught) while the command still waits, it ends the command and cancels the job on the other machine.
// A shell, never a second node process (a node process holds about 50 MB before it does anything, a shell about 1 MB). Its text is one
// line, so `ps` lists it whole; its `$0` (GUARD_MARK) names it for `outcome-factory memory`.
export const GUARD_MARK = 'of-remote-guard';
export const GUARD = [
  'job=$1; client=$2; file=$3; shift 3',
  'while kill -0 "$job" 2>/dev/null; do kill -0 "$client" 2>/dev/null || exit 0; sleep 1; done',
  'kill -9 "-$client" 2>/dev/null',
  'id=$(cat "$file" 2>/dev/null)',
  'if [ -n "$id" ]; then "$@" cancel "$id" </dev/null >/dev/null 2>&1 & c=$!; (sleep 120; kill -9 "$c" 2>/dev/null) >/dev/null 2>&1 & w=$!; wait "$c" 2>/dev/null; kill "$w" 2>/dev/null; fi',
  'rm -rf "${file%/*}"; exit 0'].join('; ');

// One agent step on the other machine. Resolves with the answer text. Rejects with `remoteDown` when the job was not taken (the
// step may run anywhere), `aborted` or `timedOut` when it was stopped here (the job there is cancelled), else with the fault:
// `pushRefused` when the remote refused the job's push, `limitHit` (with `minutes`) when the job service stopped the job at its limit,
// `settled` when no answer came after the request left (exit 5).
// A job that failed or gave no answer carries `remote`: the fault of that job, not of this machine.
// cwd: the run's worktree, a clone of the repository (a runner may read the repository and its remote from it).
// onNote(line): each line the command says while it waits (queued, running) and, with `steps`, each step line, for the card.
// onSession(): once, at the first sign that the agent's session began: the job line "running" (a login is picked) or the first step line.
// A flag the engine adds by itself (OPTIONAL) that the command refuses as an unknown argument (exit 2) is no fault: the same job
// goes again at once without it, and that command gets the flag no more until the engine starts again.
export function remoteCall(o) {
  const key = o.cmd.join('\0'), at = (o.now ?? Date.now)(), drop = new Set([...(DROPPED.get(key) ?? [])].filter(([, t]) => at - t < DROP_MS).map(([f]) => f));
  // The engine passes no key along: the machine that runs the job gives it every key of its own vault (cell/receiver/keys.mjs).
  const call = { ...o, ...(drop.has('--steps') && { steps: false }), ...(drop.has('--caller') && { caller: undefined }), ...(drop.has('--address') && { address: undefined }), ...(drop.has('--session') && { session: undefined }), ...(drop.has('--batchable') && { batchable: false }) };
  return callOnce(call).catch(e => {
    const flag = e.refused ? optionalFlagIn(e.reason) : null;
    if (!flag || !call[OPTIONAL.get(flag)]) throw e;
    DROPPED.set(key, new Map([...drop].map(f => [f, DROPPED.get(key).get(f)]).concat([[flag, at]])));
    return remoteCall(o);
  });
}
// One short call of the job command: `<cmd> <...args>` with OF_JOB_TAG left out of its environment, stdout collected, killed after waitMs.
// Resolves done(code, out) when it closes, or null for no answer in time or a command that did not start. The one spawn body of the
// job commands (jobAsk, jobRepos, jobSheet, src/sheets.mjs runnerVersion).
export function runJob({ cmd, args, cwd, env = process.env, spawner = spawn, waitMs = 30_000, set = {}, done = (code, out) => ({ code, out }) }) {
  return new Promise(resolve => {
    let out = '', timer;
    const end = v => { clearTimeout(timer); resolve(v); };
    try {
      const clean = Object.fromEntries(Object.entries(env).filter(([k, v]) => k !== 'OF_JOB_TAG' && v !== undefined));
      const c = spawner(cmd[0], [...cmd.slice(1), ...args], { ...(cwd && { cwd }), env: { ...clean, ...set }, stdio: ['ignore', 'pipe', 'ignore'] });
      timer = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} end(null); }, waitMs);
      c.stdout.on('data', d => { out += d; });
      c.on('error', () => end(null));
      c.on('close', code => end(done(code, out)));
    } catch { end(null); }
  });
}
// One question to the job service through the command (`<verb> <id>`): { code, out }, or null for no answer in time or a command
// that did not start.
export const jobAsk = ({ cmd, verb, id, cwd, env, spawner, waitMs = 30_000 }) => runJob({ cmd, args: [verb, id], cwd, env, spawner, waitMs, set: { OF_WAIT_MS: String(waitMs) } });
// Is the job still there? Asks the job service through the command (`status <id>`): queued or running is yes; any other answer, a
// command that does not know `status` and one that does not answer in 30 seconds are no, so the step may go there again.
export const jobThere = async o => { const a = await jobAsk({ ...o, verb: 'status' }); return !!a && a.code === 0 && /\b(?:queued|running)\b/i.test(a.out); };
// What an answer of the job service says of the job: 'running' (queued or running), 'ended', or null (no answer, or words that say neither).
const RUNNING_WORDS = /\b(?:queued|running)\b/i, ENDED_WORDS = /\b(?:done|finished|ended|stopped|cancell?ed|failed|exited|completed|timed out)\b/i;
export const jobState = a => !a || a.code !== 0 ? null : RUNNING_WORDS.test(a.out) ? 'running' : ENDED_WORDS.test(a.out) ? 'ended' : null;
// What the job service says it kept when it ended the job: { commit } for "saved <commit>", { nothing: true } for "nothing to save",
// else null: the engine never takes an answer that says neither as a save.
export const jobSaved = text => {
  const t = String(text ?? ''), c = /\bsaved\b[^\n]*?\b([0-9a-f]{7,40})\b/i.exec(t)?.[1];
  return c ? { commit: c } : /\b(?:nothing (?:to save|changed|to commit)|no (?:changes|edits)|had changed nothing)\b/i.test(t) ? { nothing: true } : null;
};
// A stop: `cancel <id>`, then `status <id>`, each with a time limit; never rejects. { answered, state, saved, text }: state is
// 'ended' only when an answer says so; asking again of an ended job changes nothing (a second cancel is a repeat).
export async function stopJob({ cmd, id, cwd, env, spawner, waitMs = 60_000 }) {
  waitMs ??= 60_000;
  const o = { cmd, id, cwd, env, spawner, waitMs };
  const c = await jobAsk({ ...o, verb: 'cancel' });
  if (!c) return { answered: false, state: null, saved: null, text: '' };
  const s = await jobAsk({ ...o, verb: 'status' });
  const state = jobState(s) ?? (c.code === 0 && ENDED_WORDS.test(c.out) && !RUNNING_WORDS.test(c.out) ? 'ended' : jobState(c));
  const text = `${c.out}\n${s?.out ?? ''}`;
  return { answered: true, state, saved: jobSaved(text), text: text.trim().slice(0, 400) };
}
// The repositories the job service knows now: asks the command (`repos`, one name a line or separated by commas) and gives null for
// no answer, a failure, an empty list or no answer in time, so the marks stay.
export const jobRepos = ({ cmd, cwd, env, spawner, waitMs }) => runJob({ cmd, args: ['repos'], cwd, env, spawner, waitMs, done: (code, out) => { const names = out.split(/[\s,]+/).filter(Boolean); return code === 0 && names.length ? names : null; } });
// The sheet of a machine (src/sheets.mjs): asks the command (`sheet [--host <address>]`, one JSON line with the fields of checkSheet).
// { code, out }, or null for no answer in 30 seconds or a command that did not start. A command that does not know the verb gives a
// code other than 0 or no JSON line, and the engine composes the sheet (src/sheets.mjs).
export const jobSheet = ({ cmd, host, cwd, env, spawner, waitMs }) => runJob({ cmd, args: ['sheet', ...(host ? ['--host', host] : [])], cwd, env, spawner, waitMs });
const OPTIONAL = new Map([['--steps', 'steps'], ['--caller', 'caller'], ['--address', 'address'], ['--session', 'session'], ['--batchable', 'batchable']]); // flag: the call's field that adds it
// A step nobody waits on for its answer: a review or an audit run, a judgment pass (purpose `check`) and a design judge. Pool Shark may send
// such a job to the bulk API; it decides that itself (the engine names no owner setting), so the engine only says the job can wait.
export const canWait = ({ runbook, step = {}, judges = false }) => ['review', 'audit'].includes(runbook?.id ?? runbook) || step.purpose === 'check' || !!judges;
// The command line: the OPTIONAL flags it refused, each with the time it did. A refusal lasts DROP_MS, then the flag is tried again:
// one refusal (a job service being deployed with an older version) never keeps the live steps off every later job for good.
const DROPPED = new Map();
const DROP_MS = 10 * 60_000;
const UNKNOWN_FLAG = /unknown (?:argument|option|flag)s?:?\s*['"`]?(--[A-Za-z][\w-]*)/i;
// The OPTIONAL flag a refusal names as an unknown argument, or null: such a refusal is the command's, never the ticket's.
export const optionalFlagIn = reason => { const flag = UNKNOWN_FLAG.exec(String(reason ?? ''))?.[1]; return OPTIONAL.has(flag) ? flag : null; };

function callOnce({ cmd, guarded = false, cwd, repo, address, branch, prompt, model, timeoutMs, timeoutMin = 120, stopWaitMs, permissionMode, caller, host, needs, steps = false, batchable = false, signal, onNote, onSession, onBrowserLines, helpers, onHelpers, session: goesOn, onAgentSession, env = process.env, grace = REMOTE_GRACE, spawner = spawn, vars }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error(`${cmd[0]} aborted`), { aborted: true }));
    const minutes = jobMinutes(timeoutMs, timeoutMin);
    // vars: the job command's own settings from the engine (the limiter's address and token), in its environment only. Never a key.
    const args = [...cmd.slice(1), 'run', '--kind', 'judgment', '--repo', repo, ...(address ? ['--address', address] : []), '--branch', branch, '--timeout', String(minutes),
      ...(permissionMode ? ['--permission-mode', permissionMode] : []), ...(model ? ['--model', String(model)] : []), ...(caller ? ['--caller', caller] : []), ...(host ? ['--host', host] : []), ...(needs ? ['--needs', needs] : []), ...(steps ? ['--steps'] : []), ...(batchable ? ['--batchable'] : [])];
    // Not the job's tag: the job's end must not kill the command before the guard has cancelled the job there.
    const clean = Object.fromEntries(Object.entries({ ...env, ...vars }).filter(([k, v]) => k !== 'OF_JOB_TAG' && v !== undefined));
    const dir = mkdtempSync(join(tmpdir(), 'of-remote-')), idFile = join(dir, 'job');
    // The helpers of the step go in a file. A command that refuses them refuses the call: never sent again without them.
    if (helpers) { const file = join(dir, 'helpers.json'); writeFileSync(file, JSON.stringify(helpers), { mode: 0o600 }); args.push('--helpers', file); }
    // The session the job goes on in ({ id, prompt }): the machine there falls back to the whole prompt by itself.
    if (goesOn) { const file = join(dir, 'session.json'); writeFileSync(file, JSON.stringify(goesOn), { mode: 0o600 }); args.push('--session', file); }
    let child, guard, out = '', err = '', id = null, settled = false, timer;
    const tidy = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); try { guard?.kill('SIGKILL'); } catch {} rmSync(dir, { recursive: true, force: true }); };
    const settle = (fn, v) => { if (settled) return; settled = true; tidy(); fn(v); };
    // The cancel is sent and its answer waited for with a time limit, off the stop: the error leaves at once and carries the promise
    // (`stopping`, ./remote.mjs stopJob) for the one who saves the step's work.
    const cancel = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      return id ? stopJob({ cmd, id, cwd, env: clean, spawner, waitMs: stopWaitMs }) : null;
    };
    const stop = e => { const stopping = cancel(); settle(reject, Object.assign(e, { out: out.slice(-2000), err: err.slice(-2000), ...(stopping && { jobId: id, stopping }) })); };
    const onAbort = () => stop(Object.assign(new Error(`${cmd[0]} aborted`), { aborted: true }));
    try { child = spawner(cmd[0], args, { ...(cwd && { cwd }), env: clean, stdio: ['pipe', 'pipe', 'pipe'], detached: true }); }
    catch (e) { return settle(reject, Object.assign(new Error(`the remote command did not start: ${e.message ?? e}`), { remoteDown: true })); }
    child.on('error', e => settle(reject, Object.assign(new Error(`the remote command did not start: ${e.message ?? e}`), { remoteDown: true })));
    // The shared watcher, when the job reaches it, takes the guard's part; else, or once it is lost, the step starts its own guard.
    const ownGuard = () => {
      if (settled) return;
      try {
        guard = spawner('/bin/sh', ['-c', GUARD, GUARD_MARK, String(process.pid), String(child.pid), idFile, ...cmd], { env: clean, stdio: 'ignore', detached: true });
        guard.on('error', () => {}); guard.unref();
      } catch {}
    };
    if (child.pid) ownGuard();
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => stop(Object.assign(new Error(`${cmd[0]} gave no answer ${Math.round((minutes * 60_000 + grace) / 60_000)} minutes after the step began`), { timedOut: true, kind: 'transient', remote: true })), Math.min(minutes * 60_000 + grace, 2 ** 31 - 1));
    child.stdout.on('data', d => { out += d; if (out.length > 2 * KEEP) out = out.slice(-KEEP); });
    let line = '', began = false;
    const session = () => { if (!began) { began = true; try { onSession?.(); } catch {} } };
    const read = lines => {
      for (const l of lines) {
        // The lines a job wrote in browser-runs.jsonl on the other Mac, sent back with its answer (cell/client.mjs): the engine writes them in its own.
        const b = BROWSER_LINES.exec(l);
        if (b) { try { onBrowserLines?.(JSON.parse(b[1])); } catch {} continue; }
        const g = SESSION_LINE.exec(l);
        if (g) { try { onAgentSession?.(JSON.parse(g[1])); } catch {} continue; }
        const h = HELPER_LINES.exec(l);
        if (h) { try { onHelpers?.(JSON.parse(h[1])); } catch {} continue; }
        const m = JOB_LINE.exec(l);
        if (m && m[1] !== id) { id = m[1]; try { writeFileSync(idFile, id); } catch {} }
        if (m && m[2] === 'running') session();
        if (m) { try { onNote?.(`${m[2] === 'queued' ? 'Queued' : 'Running'} on the other machine (job ${id})`); } catch {} }
        // A step line holds what the agent there read or ran: masked as a local step's act is.
        const s = steps && !m ? STEP_LINE.exec(l.trim()) : null;
        if (s) { session(); try { onNote?.(mask(s[1])); } catch {} }
      }
    };
    child.stderr.on('data', d => {
      err = (err + d).slice(-8000);
      const lines = (line + d).split('\n'); line = lines.pop();
      read(lines);
    });
    child.on('close', (code, sig) => {
      // The last line the command wrote has no newline when the job ends at once: it is a line too.
      if (line) { const l = line; line = ''; read([l]); }
      // The reason is the command's first line (a call it does not accept) or its last (no room): both are kept.
      const lines = err.trim().split('\n').map(l => l.trim()).filter(l => l && !NODE_WARNING.test(l) && !JOB_LINE.test(l) && !HELPER_LINES.test(l) && !SESSION_LINE.test(l) && !(steps && STEP_LINE.test(l))).map(serviceFirst);
      const told = lines.some(l => !LANE_LINE.test(l)) ? lines.filter(l => !LANE_LINE.test(l)) : lines;
      const said = [...new Set([told[0], told.at(-1)].filter(Boolean))].join(' | ').slice(0, 600);
      if (code === 0) return settle(resolve, out);
      // A job the service refused (exit 1 with its words): its reason is the service's own line, not the command's lane line before it.
      const rejected = code === 1 && told.find(l => REJECTED.test(l))?.slice(0, 600);
      // The card gives the refusal's own words and nothing else: a refusal is a fault of the command or of the brief.
      if (rejected) return settle(reject, Object.assign(new Error(`the job was refused: ${rejected}`), { remoteDown: true, reason: rejected, refused: rejected }));
      // Exit 2: the command does not accept this call (a brief it refuses): the same call is refused again, so it is not tried again.
      if (NOT_TAKEN.has(code)) return settle(reject, Object.assign(new Error(`the other machine took no job, so it runs here: ${said || 'no reason given'}`), { remoteDown: true, reason: said || 'no reason given', ...(NO_ROOM.test(said) && { noRoom: true }), ...(code === 2 && { refused: said || 'the command does not accept the call' }) }));
      // Every failure of a job there is marked remote, whatever its exit code or words: it holds this ticket alone, never every new
      // run as a fault of this machine would (src/controller.mjs). A refused push is told apart: its fault is the ticket's branch.
      const refused = PUSH_REFUSED.test(err) || PUSH_REFUSED.test(out.slice(-4000));
      // A job the service stopped at its limit is told apart too: the next try runs on this machine (./cli.mjs).
      const limitHit = code === 1 && !refused && told.some(l => LIMIT_HIT.test(l));
      settle(reject, Object.assign(new Error(`the job on the other machine failed (exit ${code}): ${said || out.slice(-600)}`), { code, reason: said || out.slice(-600), out: out.slice(-2000), err: err.slice(-2000), kind: 'transient', remote: true, ...(code === null && { signal: sig, faultCause: 'agent-killed' }), ...(refused && { pushRefused: true }), ...(limitHit && { limitHit: true, minutes }), ...(code === SETTLED && { settled: true, ...(id && { jobId: id }) }) }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt ?? '');
  });
}
