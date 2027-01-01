// Build what a job needs from an install's config: runbooks, adapters, code steps and wait checks.
// The controller and every job process build it the same way, so a job runs the same in either.
import { npmRead, npmCli } from '../adapters/npm.mjs';
import { localMachine } from './npm-machine.mjs';
import { VERSION } from './update.mjs';
import { clearUnreadCommands } from './proof-unread.mjs';
import { guarded, SKIPPED } from './refused-call.mjs';
import { recordFault } from './fault-record.mjs';
import { factsText } from './facts.mjs';
import { trialGuard, trialFile } from './trial.mjs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { open } from './db.mjs';
import { loadConfig } from './config.mjs';
import { resolvePolicy, MODEL_MS } from './policy.mjs';
import { builtins } from './steps.mjs';
import { loadCodeSteps, workflowSteps } from './workflows.mjs';
import { trackerOf } from '../adapters/tracker/index.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { keepTicketFiles } from './ticket-files.mjs';
import { github, visibilities, lender } from '../adapters/github.mjs';
import { writeLimiter } from './pr-limit.mjs';
import { setEnabled } from './limiter.mjs';
import { createKernel } from './github-kernel.mjs';
import { keptFacts } from './kept-facts.mjs';
import { nameKernel } from './github-process.mjs'; // loading it also gives the adapter its kernel maker
import { createKernelClient, socketPathFor, SOCKET_ENV } from './github-kernel-socket.mjs';
import { PRESETS } from '../adapters/agent/presets.mjs';
import { privateWords, screenText, screenDiff, refusal, generalize, pictureFolders, refusalLines, protectedOnly, approvalKey } from './screen.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { mask, scrub, secretReaderOf, onLimit, onConnectFault, connectFaults } from './secrets.mjs';
import { useVaults } from './sign-in-live.mjs';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { cellRescue, cellRemoval } from '../adapters/agent/cell-records.mjs';
import { runTree } from '../adapters/exec.mjs';
import { restoreLookClocks } from './watch.mjs';
import { mergeCauses } from './cause.mjs';
import { markSince, markStatusSince } from './stops-count.mjs';
import { closeFailureAsks, closeMachineAsks } from './retry-close.mjs';
import { cleared, protectedYes, letOut, takenOut, settleRepicks, settleUnneeded, settleScreenAsks } from './questions.mjs';
import { backfillPickLabels, mendCutPicks, reaskForPairs, backfillBodies } from './picks.mjs';
import { rescanOnce } from './intake.mjs';
import { remoteDoor } from './remote-door.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { dropOldMarks } from './old-marks.mjs';
import { remoteOf, reachOf } from '../adapters/agent/remote.mjs';
import { burstOf } from './burst.mjs';
import { jobNeedsOf, repoNeedsOf } from './needs.mjs';
import { accountPool } from '../adapters/accounts/index.mjs';
import { chat } from '../adapters/chat.mjs';
import { cswapAccounts } from '../adapters/accounts/cswap.mjs';
import { designJobFor } from './design-gate.mjs';

// The "jobs" switch: the lighter start (denied servers) runs only while its trial record is valid and on; a fault puts the old start back.
function jobsSwitch(file, db) {
  const g = trialGuard({ file: trialFile(file), root: join(dirname(fileURLToPath(import.meta.url)), '..'), alarm: x => db?.alarm?.(x) });
  return { denyOn: () => g.active('jobs'), onDenyFault: e => g.fault('jobs', e) };
}

export async function buildEngine(cfg, { db, detect = cswapAccounts, kernel, job = false, browserDeps } = {}) {
  const co = cfg.companions ?? {};
  // Every lesson writer is held to the screen's word list, read at each check.
  db?.setLessonRules?.({ privateWords: () => privateWords(cfg.screen) });
  if (db?.raw) { const has = !!cfg.adapters?.agent?.remoteSlots?.has; if (has) db.alarm({ key: 'engine:config:has-not-read', text: 'adapters.agent.remoteSlots.has is in the settings file and is not read: the engine reads what each machine has from its sheet. Take it out of the file.' }); else db.clearAlarm?.('engine:config:has-not-read'); }
  if (db?.raw && !job) setEnabled(db, cfg.limiter?.enabled, cfg.limiter?.off); // the config's switch of the write limiter, for every process (src/limiter.mjs)
  if (db?.raw) dropOldMarks(db); // the stored marks that held a run on one place go: one rule places each run (adapters/agent/cells.mjs placesLeft)
  if (db?.raw) backfillPickLabels(db);
  if (db?.raw) mendCutPicks(db); // an open pick question's cut findings take their full text from the run's report
  if (db?.raw) { markSince(db); markStatusSince(db); } // when the stop causes were first stored: `stops --no-cause` reads only from then
  if (db?.raw && db.kv('engine:version') !== VERSION) { clearUnreadCommands(db); db.kv('engine:version', VERSION); } // a new engine copy may read a command an older one could not
  if (db?.raw) mergeCauses(db); // open questions with one cause merge into the oldest, once; a repeat changes nothing
  if (db?.raw) closeFailureAsks(db, cfg.policy); // an open question on a failed step of no owner class closes and its step retries by rule, once
  if (db?.raw) closeMachineAsks(db, cfg.policy); // an open class-other question that only asks for a run again or an engine-machine step closes and its step retries by rule
  if (db?.raw) settleRepicks(db); // a pick he already made in the same review is not asked again
  if (db?.raw) reaskForPairs(db); // once: an open pick asked before Before and After pictures goes back to its agent for them
  if (db?.raw) settleUnneeded(db); // each open question whose need is over closes with its reason; the first start gives every one a need
  if (db?.raw) restoreLookClocks(db); // once: a proof line whose review looked on a clock before its proof gets one look, which keeps or ends the clock
  if (db?.raw) settleScreenAsks(db); // a screen question with the old labels: a removed-lines stop runs again, any other shows the current labels
  if (db?.raw) backfillBodies(db); // an open question asked with no body gets one, and a raw error leaves its title
  db?.refreshStages?.();
  rescanOnce(db, 4); // a ticket with no repo now keeps its job (src/unstick.mjs): read the whole tracker once so stored ones take it
  const a = { ...cfg.adapters, ...(!cfg.adapters?.agent && Object.hasOwn(PRESETS, co.agent) && { agent: { preset: co.agent } }) };
  const swap = !co.logins || co.logins === 'claude-swap';
  // adapters.accounts: the pool agent runs draw from (see adapters/accounts). Not set: the logins cswap holds,
  // when it is installed and the agent is Claude Code. An empty list: the agent CLI's own login. The pool is made
  // at the first agent call, so a job that only checks a wait never reads the accounts.
  const claude = (a.agent?.preset ?? 'claude-code') === 'claude-code' && !a.agent?.cmd;
  let pool;
  const poolOf = () => (pool ??= (async () => {
    const accounts = a.accounts ?? (claude && swap ? await detect() : null);
    return accounts?.length ? accountPool({ accounts, db: db ?? open(':memory:'), recheckMs: pol.recheck }) /* with no work database the pool keeps its state in memory */ : null;
  })());
  // Worktrees live under one folder beside the database; macOS Spotlight skips a folder named *.noindex.
  const pol = cfg.policy ?? resolvePolicy();
  const lim = { callMs: pol.callTimeout, pushMs: pol.pushTimeout, grace: pol.killGrace };
  // The planner's model call ends 20 s before the API route's deadline (api.modelSeconds), so a longer deadline reaches the call too.
  // What an agent run's own push is screened with (adapters/agent/push-guard.mjs).
  // adapters.repos is live (setRepos below): every reader holds these same objects, which a reload changes in place.
  const repoMap = a.repos ? { ...a.repos } : null, names = Object.keys(repoMap ?? {});
  // approved: his stored yes for the protected paths of a ticket, read at each start of an agent.
  const guard = { screen: cfg.screen ?? {}, ...(db?.raw && { approved: ticket => protectedYes(db, ticket) }), repo: a.github?.repo, ownRootBranches: a.github?.ownRootBranches, repos: Object.values(a.repos ?? {}).map(r => r.github).filter(Boolean) };
  // The public repository names, read in one GraphQL call and kept an hour in the database for every process (publicWords below).
  const openNames = { batch: slugs => visibilities(slugs, { kernel }), ...(db?.kv && { store: { get: () => db.kv('github:public-names'), set: v => db.kv('github:public-names', v) } }) };
  // Whether a repository (by its repos name; none: the one repository) allows only rebase merges: its worktrees then take in fresh
  // main by a rebase (adapters/agent/worktree.mjs). Read when a worktree opens, after the adapters below exist.
  const linearFor = async name => !!(await (name && adapters.githubFor ? adapters.githubFor({ repo: name }) : adapters.github)?.rebaseOnly?.());
  // The engine's state folder goes to the agent beside its settings (a key of the settings file would be one more to document): its Chrome job records are written there.
  const stateDir = cfg.db ? dirname(resolve(cfg.db)) : undefined;
  const agentCfg = { recordFault, configModule: () => import('../cell/receiver/config-repos.mjs'), ...(db && { limiter: writeLimiter(db) }), spillproof: cfg.spillproof, factsText, guard, policy: pol, linearFor, linear: () => linearFor(), ticketFiles: (d, t) => keepTicketFiles(d, adapters.tracker, t), words: agentWords(cfg.screen ?? {}, () => [adapters.github, ...(adapters.githubs ?? [])], openNames), closed: agentClosed(() => [adapters.github, ...(adapters.githubs ?? [])], slug => visibilities([slug], { kernel }).then(m => m.get(slug))), completeTimeout: Math.max(1, (cfg.apiLimits?.model ?? MODEL_MS) / 1000 - 20), ...(cfg.db && { worktrees: join(dirname(cfg.db), 'worktrees.noindex'), limiterFile: limiterFile(cfg.db) }), ...(a.agent ?? {}), ...(cfg.db && jobsSwitch(cfg.db, db)), abilities: Object.fromEntries((cfg.lanes ?? []).filter(l => l.abilities).map(l => [l.id, l.abilities])), env: async go => { const p = await poolOf(); return p ? p.env(go) : go({}); } };
  // adapters.github.readToken: a pool lends the token the REST reads go with (adapters/github.mjs lender); one for this process.
  const lend = a.github?.readToken ? lender(a.github.readToken) : null;
  const keepDir = cfg.db ? join(dirname(resolve(cfg.db)), 'github-reads') : null;
  // Every GitHub call goes through one kernel (src/github-kernel.mjs). A job of a serving engine asks that engine's over its socket
  // (`serve` names it in the environment); every other process has its own.
  kernel ??= job && cfg.db && process.env[SOCKET_ENV] === socketPathFor(cfg.db) ? createKernelClient(process.env[SOCKET_ENV], { callMs: lim.callMs })
    : createKernel({ ...(lend && { lend }), ...(keepDir && { keepDir }), ...(db && { db }), callMs: lim.callMs, grace: lim.grace });
  const where = { ...(a.agent?.base && { base: a.agent.base }), ...(a.agent?.remote && { remote: a.agent.remote }), ...(lend && { readToken: lend }), ...(keepDir && { keepDir }), kernel, ...(db && { limiter: writeLimiter(db), facts: keptFacts(db), commits: db }) }; // every GitHub write takes a turn from the kernel limiter
  const connectProblems = connectFaults(a.agent?.connect);
  if (connectProblems.length) throw new Error(connectProblems[0]);
  const burst = burstOf(a.agent?.burst);
  onConnectFault(x => db?.alarm?.(x)); // one alarm that names 1Password Connect when it cannot be read (src/secrets.mjs)
  onLimit(x => db?.alarm?.(x)); // one alarm when 1Password's read limit is used up (src/secrets.mjs)
  // The sign-in of an app reads its 1Password item with the engine's own reader (src/sign-in-live.mjs vaultLogin).
  useVaults(secretReaderOf({ connect: a.agent?.connect, run: runTree, by: 'sign-in' }), a.agent?.secretVaults ?? []);
  const designJob = designJobFor(a.tracker, cfg.runbooks); // a look ticket takes the design job when the install holds its runbook
  const adapters = {
    tracker: trackerOf(a.tracker?.kind)?.make({ ...a.tracker, ...(a.agent?.designSkill && { designSkill: a.agent.designSkill }) }, { scope: a.repos ? { repos: names, repoInfo: repoMap } : {}, limiter: db && writeLimiter(db), designJob })
      ?? ((!a.tracker || a.tracker.kind === 'local') && db ? local({ db, gateTitles: a.tracker?.gateTitles ?? [], ...(a.tracker?.parentJob && { parentJob: a.tracker.parentJob }), ...(a.tracker?.defaultJob && { defaultJob: a.tracker.defaultJob }) }) : null),
    github: github({ ...(a.github ?? {}), ...where, limits: lim }),
    npm: npmRead(),
    // The machine list the npm setup card picks from (src/npm-machine.mjs): this machine only; a remote build machine never runs the setup.
    npmMachines: async () => [await localMachine(npmCli())],
    // adapters.agent.burst is checked here, at start: a bad value stops the start and names its field (src/burst.mjs).
    // With burst.railway, the burst's cells are Railway instances (adapters/agent/railway.mjs); the token is read from the vault.
    agent: Object.assign(a.repos ? routedAgent(repoMap, agentCfg, { browserDeps, stateDir }) : cliAgent(agentCfg, { address: a.github?.repo, browserDeps, stateDir }), { burst }, burst?.railway && { cells: railwayCells({ settings: burst.railway, finish: a.agent?.remoteSlots?.railwayOnly ?? [], vaults: a.agent?.secretVaults ?? [], reader: secretReaderOf({ connect: a.agent?.connect, run: runTree, by: 'railway-token' }), paceMs: 30_000, rescue: cellRescue(a.agent?.burst, a.agent?.secretVaults ?? [], secretReaderOf({ connect: a.agent?.connect, run: runTree, by: 'railway-token' }), t => console.log(t)), removed: cellRemoval(t => console.log(t)), log: t => console.log(t) }) }),
    // A ticket names its repository (repos.<name>): its GitHub adapter and its agent's worktrees follow it.
    githubs: a.repos ? Object.values(a.repos).map(r => gh(r.github, r.path, r.requiredCheck, a.github?.minuteCost, lim, { ...where, deploy: r.deploy, releaseWorkflow: r.releaseWorkflow, directPaths: r.directPaths, ownRootBranches: r.ownRootBranches })) : null,
    githubFor: a.repos ? ((t, run) => { const r = repoOf(repoMap, t?.repo); if (!r) throw new Error(`ticket ${t?.id} has no known repo (${t?.repo ?? 'none'})`); return gh(run && db ? pullHome(r, db.prOpened(run)) : r.github, r.path, r.requiredCheck, a.github?.minuteCost, lim, { ...where, deploy: r.deploy, releaseWorkflow: r.releaseWorkflow, directPaths: r.directPaths, ownRootBranches: r.ownRootBranches }); }) : null,
    chat: chat({ policy: pol, ...(a.chat ?? {}) }),
    // The fix outcome, which never takes an outcome link (src/wait-link.mjs): every ticket filed through src/child.mjs reads it here.
    ...(cfg.filing?.alarms?.under && { home: cfg.filing.alarms.under }),
  };
  if (adapters.tracker && a.agent?.designSkill) adapters.tracker.designSkill = a.agent.designSkill; // a design audit may name it (src/audit-shape.mjs)
  adapters.agent.setRunbooks?.(cfg.runbooks);
  db?.setTracker?.(adapters.tracker?.name ?? null); // with an outside tracker, the board holds only its tickets (src/db.mjs upsertTicket)
  const rules = {
    screen: cfg.screen ?? {},
    ...(cfg.cards && { cards: cfg.cards }),
    ...(cfg.filing && { filing: cfg.filing }),
    ...(cfg.lanes && { lanes: cfg.lanes }),
    base: cfg.webhooks?.publicUrl?.replace(/\/+$/, '') || `http://127.0.0.1:${cfg.port}`,
    ...(cfg.classes && { classes: cfg.classes }),
    ...(a.repos && { repos: names, repoInfo: repoMap }),
    ...(cfg.web && { web: cfg.web }), // the app page it serves: the close step of page work checks it (src/page-source.mjs)
    ...(cfg.designMethod && { designMethod: cfg.designMethod }), // the design method a board requires (src/design-method.mjs)
    agentBase: a.agent?.base, agentRemote: a.agent?.remote,
    ...(a.agent?.browser?.apps && { browserSettings: a.agent.browser.apps }), // the apps' design defaults (src/design-defaults.mjs)
    ...(cfg.updaters?.length && { updaters: cfg.updaters }),
  };
  const out = screened(adapters, { screen: rules.screen, db, names: openNames });
  const { code, waits } = await allSteps(cfg, out, { ...rules, policy: pol });
  // A reload that changes only adapters.repos: a ticket for a new repository starts with no restart. The tracker reads its tickets again
  // (one held with no job while its repository was unknown gets its job), and an agent made for a changed repository is made anew.
  const setRepos = next => {
    if (!repoMap || !next || JSON.stringify(next) === JSON.stringify(repoMap)) return false;
    const changed = Object.keys({ ...repoMap, ...next }).filter(k => JSON.stringify(repoMap[k]) !== JSON.stringify(next[k]));
    for (const k of Object.keys(repoMap)) delete repoMap[k];
    Object.assign(repoMap, next);
    names.splice(0, Infinity, ...Object.keys(next));
    guard.repos.splice(0, Infinity, ...Object.values(next).map(r => r.github).filter(Boolean));
    adapters.githubs.splice(0, Infinity, ...Object.values(next).map(r => gh(r.github, r.path, r.requiredCheck, a.github?.minuteCost, lim, { ...where, deploy: r.deploy, releaseWorkflow: r.releaseWorkflow, directPaths: r.directPaths, ownRootBranches: r.ownRootBranches })));
    adapters.agent.forget?.(changed);
    if (trackerOf(adapters.tracker?.name)) db?.kvDelete?.(`${adapters.tracker.name}:since`);
    return true;
  };
  return { runbooks: cfg.runbooks, adapters: out, rules, code, waits, policy: pol, repos: repoMap, setRepos, lend, kernel };
}

// The private words a public place is held to: screen.wordsFile, read again at each call, less the names of public repositories.
// A public repository's name is no private word, anywhere: a listed word that is just that name is not read.
// ghs: the GitHub adapters whose public names are taken out. The answer is kept an hour. With `batch` (many slugs -> Map of
// visibility, adapters/github.mjs visibilities) all repositories are read in one call; when that fails each is asked by itself, as
// with no batch. With `store` ({ get, set }, the database) every process of the engine shares the one answer: a job process reads
// it there and asks GitHub nothing (a run asked once for each repository before: 46 repositories, 46 calls a run).
export function publicWords(screen, ghs, { batch, store } = {}) {
  let open = null; // { names, until }
  const publicNames = async () => {
    if (open && open.until > Date.now()) return open.names;
    const hubs = ghs().filter(g => g?.slug && g.visibility), key = hubs.map(g => g.slug).sort().join(' ');
    let kept = null;
    try { kept = JSON.parse(store?.get() ?? 'null'); } catch {}
    if (kept?.key === key && kept.until > Date.now() && Array.isArray(kept.names)) { open = { names: new Set(kept.names), until: kept.until }; return open.names; }
    const names = new Set();
    let whole = true, seen = null;
    if (batch && hubs.length) { try { seen = await batch(hubs.map(g => g.slug)); } catch { seen = null; } }
    for (const g of hubs) {
      try { if ((seen ? seen.get(g.slug) : await g.visibility()) === 'public') names.add(g.slug.split('/').pop().toLowerCase()); } catch { whole = false; }
    }
    if (whole) {
      open = { names, until: Date.now() + 3600000 };
      try { store?.set(JSON.stringify({ key, names: [...names], until: open.until })); } catch {}
    }
    return names;
  };
  return async () => {
    const all = privateWords(screen);
    if (!all.length) return all;
    const names = await publicNames();
    return all.filter(w => !names.has(w.source.replace(/\\b|^\^|\$$|\\(?=-)/g, '').toLowerCase()));
  };
}

// The words an agent step's prompt names for the repository `slug` (adapters/agent/cli.mjs): none for a private repository; a public
// one, or one whose visibility cannot be read, gets the listed words. Read again at each step.
export function agentWords(screen, ghs, shared) {
  const listed = publicWords(screen, ghs, shared);
  return async slug => {
    let seen = null;
    try { seen = await ghs().find(g => g?.slug && g.slug === slug)?.visibility?.(); } catch {}
    return seen === 'private' ? [] : (await listed()).map(w => w.source);
  };
}

// Is the repository `slug` private, read now? Only then do a run's pictures and attached files go to a ref of it for a job on another
// machine (adapters/agent/carried.mjs). A public repository, or one whose visibility cannot be read, is not: anyone could fetch them.
export function agentClosed(ghs, read = null) {
  return async slug => {
    try {
      const own = ghs().find(g => g?.slug && g.slug === slug);
      return (own ? await own.visibility?.() : await read?.(slug)) === 'private'; // a repository the engine has no adapter for (the carry repository) is read by its name
    } catch { return false; }
  };
}

// The outbound screen (src/screen.mjs), applied once, here: every adapter method that sends text or code out of the engine runs it
// first. A stop with a ticket asks the owner (a typed question tied to the exact lines); with no ticket or no database it refuses.
// A push or pull request names its ticket in its arguments. The screen reads the push's diff and changed paths itself.
// words: the private words, for a caller that has them already; else the list is read at each call.
// approved: the hashes of protected lines the owner let out, for a caller with no database (the push guard of an agent's session).
export function screened(adapters, { screen = {}, db, names, approved = [], words: given } = {}) {
  const gate = (ticket, stops) => {
    if (!stops.length) return;
    // A stop quotes its lines to the owner: a secret value in one is masked first.
    stops = stops.map(s => ({ ...s, lines: s.lines.map(l => ({ ...l, text: mask(l.text) })) }));
    // A value read from 1Password is never approved out: the push is refused, its lines masked.
    const held = stops.find(s => s.rule === 'secret-value');
    if (held) throw Object.assign(refusal(`a secret value read for a run is in ${held.lines.map(l => `${l.path}: ${l.text.trim()}`).join('; ').slice(0, 500)}`), { stops });
    // A new picture or video outside the repository's allowed folders is refused, never asked about.
    const pics = stops.find(s => s.rule === 'pictures');
    if (pics) throw Object.assign(refusal(`a new picture or video outside the allowed folders; put it in one of them or take it out:\n${refusalLines([pics]).join('\n')}`), { stops });
    if (!db && protectedOnly(stops) && approved.includes(approvalKey(stops))) return;
    if (!db || !ticket) throw Object.assign(refusal(`${stops.map(s => s.rule).join(', ')}; there is no ticket to ask`), { stops });
    cleared(db, ticket, stops);
  };
  const closed = async g => (await g.visibility?.()) === 'private'; // the destination repository is private
  const listed = given ? async () => given : publicWords(screen, () => [adapters.github, ...(adapters.githubs ?? [])], names);
  const say = async (ticket, texts) => gate(ticket, screenText(texts, await listed()));
  const wrap = (obj, fns) => obj && { ...obj, ...Object.fromEntries(Object.keys(fns).filter(k => obj[k]).map(k => [k, (...a) => fns[k](obj[k].bind(obj), ...a)])) };
  // The stops of a push or of an open pull request's head: its branch name, then each commit it adds to its base. commit: its head, read first.
  const stopsOf = async (g, a, commit) => {
    const words = await closed(g) ? [] : await listed(), stops = screenText({ branch: a.branch }, words);
    if (g.diff) {
      let diff;
      const opts = { ...screen, words, held: t => mask(t) !== t, pictures: pictureFolders(screen, g.slug) };
      try { a = { ...a, commit: await commit() }; diff = await g.diff(a); }
      catch (e) {
        // A diff past the read limit is read in pieces (each its own diff), never refused for its size and never read in part.
        if (!g.diffChunks || !/printed more than/.test(e.message)) throw Object.assign(refusal(`the diff cannot be read: ${e.message}`), { faultCause: 'diff-unreadable' });
        try { diff = await g.diffChunks(a); }
        catch (e2) { throw Object.assign(refusal(`the diff cannot be read: ${e2.message}`), { faultCause: 'diff-unreadable' }); }
      }
      const held = async list => {
        // A protected line the base already holds (a '+' line it has, a '-' line it lacks) is the base's own text, replayed under another
        // commit id: it is no stop of this branch. Only the protected rule is lightened; every other rule still reads every line.
        const paths = [...new Set(list.flatMap(s => s.rule === 'protected' ? s.lines.filter(l => l.sign === '+' || l.sign === '-').map(l => l.path) : []))];
        if (!paths.length || !g.baseLines) return list;
        let base;
        try { base = await g.baseLines({ ...a, paths }); } catch { return list; }
        return list.map(s => {
          if (s.rule !== 'protected') return s;
          const lines = s.lines.filter(l => { const f = base[l.path]; return !(f && (l.sign === '+' ? f.has(l.text) : l.sign === '-' && !f.has(l.text))) && !(l.sign === '-' && f === null); });
          if (lines.length === s.lines.length) return s;
          const { whole, ...rest } = s;
          return { ...rest, lines };
        }).filter(s => s.lines.length);
      };
      const more = [];
      if (Array.isArray(diff)) {
        // "whole" (every changed line stopped) is true only of the whole diff, which no piece shows: it is dropped.
        for (const piece of diff) more.push(...(await screenDiff(piece, opts)).map(({ whole, ...s }) => s));
      } else more.push(...await screenDiff(diff, opts));
      stops.push(...await held(more));
    }
    return { a, stops };
  };
  // screen.status on every open pull request, whoever pushed it (a desktop session, a person): a head that does not carry the
  // context yet is screened like a push and gets success when clean, failure when the screen stops it (the stop's lines stay
  // here, never in the public status). Without it a required check only the engine posts never comes.
  // A head whose status failed is not posted again until the head changes or an hour passes: a write that fails the same way (a fork's
  // head GitHub cannot find) took a turn at every tick and never a pass.
  const failedStatus = new Map(), STATUS_RETRY = 60 * 60_000;
  // A head the screen refuses only for text in earlier commits of its branch, while the files of the branch pass: no later commit clears it, and an
  // agent may not force push, so the engine makes the one commit of the same files with REST (adapters/github.mjs oneCommit), as itself, with the
  // title of the pull request. The files and that message are screened first; the new head carries no context, so the sweep screens it again
  // before any merge. A branch that moved, a hit in the newest commit or in a protected path, and a repository that takes a squash merge are
  // left to the build as before. true: the branch was made one commit.
  const OWN = { name: 'Outcome Factory', email: 'noreply@outcome-factory.invalid' };
  const squashRefused = async (g, pr, stops) => {
    if (!(g.oneCommit && g.oneDiff && pr.title && pr.base)) return false;
    const lines = stops.flatMap(s => (['private-words', 'secret'].includes(s.rule) ? s.lines : [null]));
    if (!lines.length || lines.some(l => !l?.commit || l.commit === pr.commit)) return false;
    try {
      const words = await closed(g) ? [] : await listed(), opts = { ...screen, words, held: t => mask(t) !== t, pictures: pictureFolders(screen, g.slug) };
      const diff = await g.oneDiff({ commit: pr.commit, base: pr.base, message: pr.title, author: OWN });
      if ((await screenDiff(diff, opts)).length) return false;
      return !!(await g.oneCommit(pr.number, { force: true, head: pr.commit, message: pr.title, author: OWN }))?.head;
    } catch (e) { if (e?.retryAt || e?.rateLimited) throw e; return false; }
  };
  const screenOpen = async () => {
    const done = [];
    for (const g of (adapters.githubs ?? [adapters.github]).filter(x => x?.prHeads && x.status)) {
      // A repository whose list is refused is read once, then skipped while the settings and the engine start stay the same (src/refused-call.mjs).
      const heads = db ? await guarded(db, { name: 'screen-status', target: g.slug ?? 'repository', settings: screen, named: true }, () => g.prHeads()) : await g.prHeads();
      if (heads === SKIPPED) continue;
      for (const pr of heads) {
        if (pr.contexts.includes(screen.status)) continue;
        const fk = `${g.slug ?? ''}#${pr.number}@${pr.commit}`, was = failedStatus.get(fk);
        if (was && Date.now() - was < STATUS_RETRY) continue;
        try {
          await g.fetchPr?.(pr.number);
          const { stops } = await stopsOf(g, pr, () => pr.commit);
          const clean = !stops.length || (!!db && letOut(db, stops, id => branchFor(id, adapters.agent?.branchPrefix) === pr.branch)); // his yes to exactly these protected lines counts here too
          if (!clean && await squashRefused(g, pr, stops)) { done.push({ repo: g.slug, number: pr.number, squashed: true }); continue; }
          await g.status({ ...pr, context: screen.status, state: clean ? 'success' : 'failure', description: clean ? 'clean (Outcome Factory outbound screen)' : 'the outbound screen stopped this head; run it from the engine' });
          done.push({ repo: g.slug, number: pr.number, clean });
        } catch (e) { failedStatus.set(fk, Date.now()); console.error(`screen status: ${g.slug ?? 'repository'} pull request ${pr.number}: ${e.message}`); }
      }
    }
    return done;
  };
  const made = new WeakMap(); // one screened wrapper for each adapter, so a hub stays one object
  const code = g => g && (made.get(g) ?? made.set(g, { ...wrapCode(g), ...(db && g.diff && { askProtected: a => askProtected(g, a) }) }).get(g));
  // The owner took the stopped lines out, and only the protected-path rule still stops, in commits the branch holds although its last
  // state no longer has the lines: the unpushed commits are written again without them. A commit already on GitHub is not rewritten;
  // the question then says so. A key or a private word is never cleared this way.
  const dropTaken = async (g, a, stops) => {
    if (!(db && a.ticket && g.dropPaths && protectedOnly(stops) && takenOut(db, a.ticket))) return { a, stops };
    const paths = [...new Set(stops.flatMap(s => s.lines.map(l => l.path)))];
    let r = null;
    try { r = await g.dropPaths({ ...a, paths }); } catch { /* the branch is as it was */ }
    if (r && r.tip !== a.commit) {
      const from = a.commit;
      ({ a, stops } = await stopsOf(g, a, async () => r.tip));
      db.addEntry({ ticket: a.ticket, kind: 'note', key: `dropped:${a.ticket}:${r.tip}`, body: { text: `The engine wrote the unpushed commits of ${a.branch} again without the lines the owner had taken out of ${paths.length} ${paths.length === 1 ? 'path' : 'paths'}: ${from} became ${r.tip}.` } });
    } else if (r?.pushed?.length) {
      const on = new Set(r.pushed);
      stops = stops.map(s => ({ ...s, lines: s.lines.map(l => (on.has(l.commit) ? { ...l, pushed: true } : l)) }));
    }
    return { a, stops };
  };
  // An agent's push that its guard refused for a protected path (src/runner.mjs): the branch is screened with its ticket, so the stop is a
  // question to the owner, asked once for the exact lines. Any other rule beside it asks nothing: the agent clears that first.
  const askProtected = async (g, a) => {
    let stops;
    ({ a, stops } = await stopsOf(g, a, () => g.tip?.(a)));
    if (!protectedOnly(stops)) return;
    ({ a, stops } = await dropTaken(g, a, stops));
    gate(a.ticket, stops);
  };
  const wrapCode = g => wrap(g, {
    // A private repository is no public place: its text and diff are not read for private words (the other rules still run).
    // A public one is: its comment and release text is written again with a generic phrase before the screen reads it.
    async push(go, a) {
      let stops;
      ({ a, stops } = await stopsOf(g, a, () => g.tip?.(a)));
      ({ a, stops } = await dropTaken(g, a, stops));
      gate(a.ticket, stops);
      const pushed = await go(a);
      // screen.status: a commit status posted on the pushed head once the screen passed it (a repository rule may require it, such as
      // `public-scan`), so the merge does not wait on a check no one else posts.
      if (screen.status && g.status) await g.status({ ...a, context: screen.status, state: 'success', description: 'clean (Outcome Factory outbound screen)' });
      return pushed;
    },
    // A comment on a pull request is public text: written again with a generic phrase, then read as a release's text is.
    async closePr(go, number, comment, ticket) {
      comment = mask(comment);
      if (comment == null || await closed(g)) return go(number, comment);
      const w = await listed(), clean = generalize(comment, w);
      await say(ticket, { comment: clean });
      return go(number, clean);
    },
    async release(go, a) {
      a = { ...a, title: mask(a.title), ...(a.notes != null && { notes: mask(a.notes) }) };
      if (await closed(g)) return go(a);
      const w = await listed(), clean = { ...a, title: generalize(a.title, w), ...(a.notes != null && { notes: generalize(a.notes, w) }) };
      await say(a.ticket, { tag: a.tag, title: clean.title, notes: clean.notes });
      return go(clean);
    },
  });
  // screen.tracker false: the tracker is private, so its text is not read for private words. A public one gets each private word of a
  // comment (a question is posted as one) and of a new ticket written as the generic phrase, as a pull request does: nothing to ask.
  // A comment and a chat post carry a secret value masked (src/secrets.mjs). A copy of the tracker over another database is wrapped too.
  const general = async t => (screen.tracker === false || t == null ? t : generalize(t, await listed()));
  const tracked = t => wrap(t, {
    async comment(go, ticket, text, key) { return go(ticket, await general(scrub(text)), key); },
    async create(go, spec) { return go({ ...spec, title: await general(scrub(spec.title)), ...(spec.body != null && { body: await general(scrub(spec.body)) }) }); },
    forDb: (go, h) => tracked(go(h)),
  });
  return {
    ...adapters,
    tracker: tracked(adapters.tracker),
    chat: wrap(adapters.chat, { async post(go, text, o) { text = mask(text); await say(null, { post: text }); return go(text, o); } }),
    github: code(adapters.github),
    githubFor: adapters.githubFor && ((t, run) => code(adapters.githubFor(t, run))),
    ...(screen.status && { screenOpen }),
  };
}

// A repository by name: only a name the config lists (a ticket's `constructor` is no repository).
import { pullHome } from './pr-home.mjs';
import { limiterFile } from '../adapters/agent/write-turn.mjs';
const repoOf = (repos, name) => (Object.hasOwn(repos, name) ? repos[name] : undefined);
export function routedAgent(repos, cfg, { browserDeps, stateDir } = {}) {
  const made = {};
  const forRepo = name => {
    const placeNeeds = () => ({ jobNeeds, repoNeeds: repoNeedsOf(far ?? {}, repos) });
    // An outcome review has no repository of its own: it runs in a plain folder, one for each run, where it may write its report.
    const home = !name && cfg.remoteSlots?.home ? repoOf(repos, cfg.remoteSlots.home) : null;
    if (!name) return (made[''] ??= cliAgent({ ...cfg, repo: undefined, worktrees: undefined, ...(cfg.remoteSlots?.home && { remoteSlots: { ...cfg.remoteSlots, homeDir: home?.path } }) }, cfg.cwd ? { address: home?.github, placeNeeds, browserDeps, stateDir } : { scratch: join(cfg.worktrees ?? tmpdir(), 'of-no-repo'), address: home?.github, placeNeeds }));
    const r = repoOf(repos, name);
    if (!r) throw Object.assign(new Error(`no repo ${name ?? '(none)'} in adapters.repos`), { faultCause: 'unknown-repo' });
    return (made[name] ??= cliAgent({ ...cfg, ...(cfg.guard && { guard: { ...cfg.guard, repo: r.github, ownRootBranches: r.ownRootBranches } }), repo: r.path, worktrees: cfg.worktrees ? `${cfg.worktrees}/${name}` : undefined, ...(cfg.linearFor && { linear: () => cfg.linearFor(name) }) }, { address: r.github, releaseNotes: r.releaseNotes ?? /\/outcome-factory$/.test(r.github ?? ''), needs: r.needs, placeNeeds, browserDeps, stateDir }));
  };
  // The done report of an outcome reads the board and writes a document: it needs no repository, so a label that names a repository
  // the engine no longer lists (a retired one) never stops it. It runs in the plain folder of an outcome review.
  // A build's last live check reads the live system, never the branch: it runs there too, so the build's worktree stays as it is.
  const nameOf = ctx => (ctx.outputs?.due?.live ? '' : ctx.runbook?.id === 'report' && ctx.ticket?.repo && !repoOf(repos, ctx.ticket.repo) ? '' : ctx.ticket?.repo);
  let far = remoteOf(cfg.remoteSlots), jobNeeds = {};
  return {
    name: cfg.preset ?? 'claude-code',
    branchPrefix: cfg.branchPrefix,
    remote: cfg.remote, // the remote and base branch the design review and the landing read (adapters/agent/cli.mjs)
    base: cfg.base,
    get remoteSlots() { return far && { ...reachOf(far, repos, cfg.burst), jobNeeds, ...(cfg.browser?.apps && { browserApps: cfg.browser.apps }) }; }, // read at each use: a reload of the repositories counts at once
    setRunbooks: books => { jobNeeds = jobNeedsOf(books); }, // the needs of each job's steps (src/needs.mjs)
    // A reload that changes adapters.agent.remoteSlots (slots, repos, home): placement reads the new settings at once, and each
    // repository's agent is made anew at its next step. A run already on the other machine keeps its place: a lower count stops
    // nothing, the cells empty as runs end. True when they changed.
    setRemote: r => {
      if (JSON.stringify(r ?? null) === JSON.stringify(cfg.remoteSlots ?? null)) return false;
      cfg = { ...cfg, remoteSlots: r ?? undefined };
      far = remoteOf(r);
      for (const n of Object.keys(made)) delete made[n];
      return true;
    },
    // A reload that changes adapters.agent.model or models: each repository's agent names the new model at its next call.
    setModels: ({ model, models } = {}) => {
      cfg = { ...cfg, model, models };
      for (const a of Object.values(made)) a.setModels({ model, models });
    },
    forget: names => { for (const n of names) delete made[n]; }, // a repository whose entry changed gets a new agent at its next run
    run: async ctx => forRepo(nameOf(ctx)).run(ctx),
    dir: ctx => forRepo(ctx.ticket?.repo).dir?.(ctx),
    heldPush: ctx => forRepo(ctx.ticket?.repo).heldPush?.(ctx) ?? false,
    // The ticket's repository when it is known (a controller that never ran the job made no agent for it).
    finish: async ctx => {
      if (ctx.ticket?.repo) await forRepo('').finishLocal?.({ ...ctx, ticket: { id: ctx.ticket.id }, done: true }); // the plain folder of a run that used one
      if (!ctx.ticket?.repo || repoOf(repos, ctx.ticket.repo)) return forRepo(ctx.ticket?.repo).finish?.(ctx);
      let saved = null;
      for (const a of Object.values(made)) saved = (await a.finish?.(ctx)) ?? saved;
      return saved;
    },
    sweepTmp: ids => forRepo('').sweepTmp?.(ids),
    // The sweep removes the kept folders of tickets that are over: each repository's agent holds its own kept root.
    sweepKept: arg => Object.keys(repos).flatMap(n => forRepo(n).sweepKept?.(arg) ?? []),
    // The job service's repository list (src/controller.mjs): read through the no-repository agent, which holds the home folder.
    repoList: () => forRepo('').repoList(),
    sheetAsk: host => forRepo('').sheetAsk(host),
    sheetUpdate: prompt => forRepo('').sheetUpdate(prompt),
    // A run that moves to another machine: its own repository's agent commits and pushes its worktree.
    handOff: async ctx => forRepo(ctx.ticket?.repo).handOff?.(ctx),
    // A run that goes on under its own id (a shutdown, a crash): its work saved, its worktree kept.
    save: async ctx => forRepo(ctx.ticket?.repo).save?.(ctx),
    // A run that comes back from the other machine: its own repository's agent brings in what the other machine pushed.
    handBack: async ctx => forRepo(ctx.ticket?.repo).handBack?.(ctx),
    // A push refused for old history: its own repository's agent moves the old branches out and drops the run's worktree.
    restartFromMain: async ctx => forRepo(ctx.ticket?.repo).restartFromMain?.(ctx),
    limitMs: step => cliAgent(cfg).limitMs(step),
    secrets: list => cliAgent(cfg).secrets(list), // a code step's own vault read (the PostHog watcher's look)
    interpret: (...x) => cliAgent(cfg).interpret?.(...x),
    reply: (...x) => cliAgent(cfg).reply?.(...x),
    complete: (...x) => cliAgent(cfg).complete?.(...x),
  };
}
const hubs = {};
// One adapter for each repository and its settings: a reload that changes a setting (deploy, releaseWorkflow) makes it anew.
const gh = (repo, cwd, requiredCheck, minuteCost, lim, where = {}) => (hubs[JSON.stringify([repo, cwd, requiredCheck, where])] ??= github({ repo, cwd, requiredCheck, limits: lim, ...where, ...(minuteCost && { minuteCost }) }));

export async function allSteps(cfg, adapters, rules = {}) {
  const b = builtins(adapters, rules);
  const own = await loadCodeSteps(cfg, adapters);
  return { code: { ...b.code, ...workflowSteps(adapters, cfg), ...own.code }, waits: { ...b.waits, ...own.waits } };
}

export default async function engine({ config, db }) {
  process.env.OF_CONFIG ??= resolve(config);
  const built = await buildEngine(loadConfig(config, { job: true }), { db, job: true });
  nameKernel(built.kernel); // a caller in this job that is handed no kernel uses this one, not a bare one of its own
  built.adapters.door ??= remoteDoor({ ownRun: true }); // a job holds no API server: its plans go to the serving engine's door (src/remote-door.mjs)
  return built;
}
