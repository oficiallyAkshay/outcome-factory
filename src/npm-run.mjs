// The one engine action that sets up npm for a package: sign in, claim the name, add the trusted publisher, start the release.
// The owner's press starts it (src/npm-setup.mjs keeps the records); a build never does. Each step reads the real state first and is
// skipped when it is already true. The state of each step is kept in the record of the package (entries of kind `npm-setup`), so Try
// again starts from the step that failed and an engine restart loses nothing.
//
// The sign-in of npm lives in one temporary settings file that only this setup uses. It is removed when the setup ends, fails or is
// stopped, and by sweepTemp at the next engine start. It is never read here, and no text this module keeps or logs holds it (scrub).
// Because it goes with the setup, a Try again signs in again before its first npm step; a step that is not an npm step (the release)
// needs no sign-in.
//
// The `npm` it runs is an adapter (adapters/npm.mjs npmCli); a test gives a stand-in that behaves as the installed npm does:
// `npm login --auth-type=web` prints "Login at:" and the address on the output even with no terminal (lib/utils/open-url.js
// outputMsg), while a request for a one-time code (EOTP) with no terminal only fails, with no address (lib/utils/auth.js otplease).
import { sleep } from './time.mjs';
import { mkdtempSync, rmSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { recordsOf, advanceSteps, askedOf, KIND } from './npm-setup.mjs';
import { MIN_NPM, npmAtLeast, pickMachine } from './npm-machine.mjs';
import { Fail, runSteps, begin as beginRun, end as endRun, stop as stopRun, isActive as runActive, scrub as scrubText } from './step-run.mjs';

export { MIN_NPM, npmAtLeast, pickMachine };

export const PLACEHOLDER_VERSION = '0.0.0';
export const TMP_PREFIX = 'of-npm-setup-';
export const STEPS = ['check', 'sign-in', 'claim', 'trust', 'release'];
export const RUN_WAIT = { tries: 12, ms: 5000 };

// ---- no secret in any text: the engine's own check (src/step-run.mjs), cut to 500 characters
export const scrub = (text, extra = []) => scrubText(text, extra, 500);

// ---- the temporary sign-in
export const makeTemp = (root = tmpdir()) => { const dir = mkdtempSync(join(root, TMP_PREFIX)); return { dir, file: join(dir, 'npmrc') }; };
export const dropTemp = t => { if (t?.dir) rmSync(t.dir, { recursive: true, force: true }); };
// At an engine start no setup of this process runs, so every folder of this kind that is left is the trace of an engine that died.
export function sweepTemp(root = tmpdir()) {
  const gone = [];
  for (const n of existsSync(root) ? readdirSync(root) : []) if (n.startsWith(TMP_PREFIX)) { rmSync(join(root, n), { recursive: true, force: true }); gone.push(n); }
  return gone;
}

// ---- the steps
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
const matches = (t, f) => same(t.repo, f.repo) && same(t.workflow, f.workflow) && same(t.environment ?? '', f.environment ?? '') && (t.publish ?? t.permission === 'publish');

export const stepsOf = (db, pkg) => recordsOf(db, pkg).at(-1)?.steps ?? {};
export const isActive = pkg => runActive(pkg);

// The tickets that get the release run: the setup's own and each that asks. A done one reads no instruction (its new ticket asks in its
// place), so it is left out while another is there.
export function releaseTickets(db, pkg) {
  const all = [...new Set([recordsOf(db, pkg).at(-1)?.ticket, ...askedOf(db, pkg).filter(a => a.state === 'asked').map(a => a.ticket)].filter(Boolean))];
  const open = all.filter(t => db.ticket(t)?.stage !== 'done');
  return open.length ? open : all;
}

// Run the setup of one package. Starts from the first step that is not done. Answers { busy } while one runs for the package, else
// { ok: true } or { failed: { step, reason } } (also when stopped). deps: { npm, github(ticket), machines(), sleep, tmpRoot, log, wait }.
export async function runSetup(db, pkg, deps) {
  if (runActive(pkg)) return { busy: true };
  const f = recordsOf(db, pkg).findLast(r => r.fields)?.fields;
  if (!f) return { failed: { step: 'check', reason: `no setup of ${pkg} is recorded with its repository and workflow` } };
  const mine = beginRun(pkg);
  const ctl = { signal: mine.signal };
  const { npm, log = () => {}, sleep: sleepFor = ms => sleep(ms) } = deps, wait = { ...RUN_WAIT, ...(deps.wait ?? {}) };
  let temp = null;
  const done = (step, extra = {}) => advanceSteps(db, pkg, { step, state: 'running', ...extra });
  const stopped = () => { if (ctl.signal.aborted) throw new Fail('stopped', 'the owner stopped the setup'); };
  const signed = async () => {
    stopped();
    if (temp) return;
    temp = makeTemp(deps.tmpRoot);
    let shown = false;
    await npm.login({ userconfig: temp.file, signal: ctl.signal, onUrl: url => { shown = true; advanceSteps(db, pkg, { state: 'running', approve: url }); log(`npm setup of ${pkg}: approve at ${url}`); } })
      .catch(e => { throw new Fail('sign-in', ctl.signal.aborted ? 'the owner stopped the setup' : scrub(shown ? e.message : `npm gave no approval address: ${e.message}`, [temp.file])); });
    advanceSteps(db, pkg, { state: 'running', approve: null });
    done('sign-in');
  };
  const steps = [
    { id: 'check', run: async () => {
      const mine = pickMachine(await deps.machines?.());
      advanceSteps(db, pkg, { state: 'running', machine: { canRun: !mine.none, ...(mine.none ? { why: mine.none } : {}) } });
      if (mine.none) throw new Fail('check', mine.none);
      stopped();
      const have = await npm.version();
      if (!npmAtLeast(have)) throw new Fail('check', `npm ${MIN_NPM} or newer is needed on this machine; it has npm ${have}`);
      done('check');
    } },
    { id: 'claim', run: async () => {
      await signed();
      const user = await npm.whoami({ userconfig: temp.file, signal: ctl.signal }), seen = await npm.owners(pkg, { userconfig: temp.file, signal: ctl.signal });
      if (seen.found && !seen.maintainers.some(m => same(m, user))) throw new Fail('claim', `the name ${pkg} belongs to someone else on npm, not to the signed-in account`);
      if (seen.found) done('claim', { skipped: true });
      else {
        const dir = mkdtempSync(join(deps.tmpRoot ?? tmpdir(), `${TMP_PREFIX}pkg-`));
        try {
          writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: pkg, version: PLACEHOLDER_VERSION, description: 'Placeholder that holds the name.' }, null, 2));
          writeFileSync(join(dir, 'README.md'), `# ${pkg}\n\nThis placeholder holds the name; the first release replaces it.\n`);
          await npm.publish({ dir, access: 'public', userconfig: temp.file, signal: ctl.signal });
        } catch (e) { throw new Fail('claim', ctl.signal.aborted ? 'the owner stopped the setup' : scrub(e.message, [temp.file])); } finally { rmSync(dir, { recursive: true, force: true }); }
        done('claim', { version: PLACEHOLDER_VERSION });
      }
    } },
    { id: 'trust', run: async () => {
      await signed();
      const list = await npm.trustList(pkg, { userconfig: temp.file, signal: ctl.signal });
      if (list.some(t => matches(t, f) && !t.expired)) { done('trust', { skipped: true }); advanceSteps(db, pkg, { via: 'hand' }); } // a publisher that was there before: not this setup's work
      else {
        for (const t of list.filter(t => t.expired && matches({ ...t, publish: true }, f))) await npm.trustRevoke(pkg, t.id, { userconfig: temp.file, signal: ctl.signal });
        try { await npm.trustAdd(pkg, f, { userconfig: temp.file, signal: ctl.signal }); }
        catch (e) { throw new Fail('trust', ctl.signal.aborted ? 'the owner stopped the setup' : scrub(e.message, [temp.file])); }
        done('trust');
      }
      advanceSteps(db, pkg, { state: 'set-up' });
    } },
    // The release: one run of the named workflow for each ticket that shares the card.
    { id: 'release', run: async () => {
      stopped();
      const tickets = releaseTickets(db, pkg);
      const runs = { ...(stepsOf(db, pkg).release?.runs ?? {}) };
      for (const t of tickets.filter(t => !runs[t])) {
        const hub = deps.github(t), since = db.now() - 60_000;
        try { await hub.runWorkflow(f.workflow); } catch (e) { throw new Fail('release', `the workflow ${f.workflow} did not start for ${t}: ${scrub(e.message)}`); }
        let run = null;
        for (let i = 0; i < wait.tries && !run; i++) { stopped(); run = (await hub.workflowRuns(f.workflow, since))?.[0] ?? null; if (!run && i < wait.tries - 1) await sleepFor(wait.ms); }
        if (!run) throw new Fail('release', `no run of ${f.workflow} appeared for ${t}`);
        if (run.conclusion && run.conclusion !== 'success') throw new Fail('release', `the run of ${f.workflow} for ${t} failed (${run.conclusion})`);
        runs[t] = run.url;
        advanceSteps(db, pkg, { step: 'release', state: 'running', runs: { ...runs }, partial: true });
        db.addEntry({ ticket: t, kind: 'instruction', key: `npm-release:${pkg}:${t}:${Object.keys(runs).length}`, body: { text: `The npm setup of ${pkg} is done and the release run started: ${run.url}` } });
      }
      advanceSteps(db, pkg, { step: 'release', state: 'set-up', runs, failed: null });
    } },
  ];
  try {
    // The check and the release run every time; a claim or a trust that is recorded is not done again.
    // The check and the release run every time; a claim or a trust that is recorded is not done again.
    return await runSteps({ steps, signal: ctl.signal, stopText: 'the owner stopped the setup', isDone: id => (id === 'claim' || id === 'trust') && !!stepsOf(db, pkg)[id],
      fail: (_step, reason, e) => {
        const at = e instanceof Fail ? e.step : _step.id, why = e instanceof Fail ? reason : scrub(e?.message ?? e, [temp?.file]);
        advanceSteps(db, pkg, { state: 'failed', failed: { step: at, reason: why, at: db.now() }, approve: null });
        log(`npm setup of ${pkg} failed at ${at}: ${why}`);
      } });
  } finally {
    dropTemp(temp);
    endRun(pkg);
  }
}

// Stop: ends the running npm process (the signal reaches it) and keeps the finished steps. false when none runs for the package.
export const stopSetup = pkg => stopRun(pkg);

// The packages whose last record says running while no setup of this process runs them (an engine that died part way): started
// again from the first step not done.
export const unfinished = db => [...new Set(db.keyed(`${KIND}:record:`).map(e => e.body.package))].filter(p => recordsOf(db, p).at(-1)?.state === 'running' && !runActive(p));
