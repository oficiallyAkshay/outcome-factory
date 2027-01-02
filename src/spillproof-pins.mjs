// The hourly check keeps every public repository's Spillproof step on the latest release: when a repository's workflow pins an
// older commit, one pull request moves the pin to the release's full commit (with "# <tag>" after it). A repository with no step
// gets an alarm line instead, since the step goes into its existing required check by hand. The alarm, keyed
// spillproof-pin:<org/name>, clears when the pin is current. A leaf: it imports only the clonometer list reader.
import { listOwned } from './clonometer-check.mjs';
import { write, writeKind } from './github-write.mjs';
import { isRateFault } from './error-kind.mjs';

const ORG = ['oficially', 'Ak', 'shay'].join('');
export const SPILLPROOF = `${ORG}/spillproof`;
export const pinAlarmKey = slug => `spillproof-pin:${String(slug).toLowerCase()}`;
export const PIN_GRACE_MS = 2 * 3_600_000;
export const PIN_ATTEMPTS = 3;
const STEP = new RegExp(`(uses:[ \\t]*${ORG}/spillproof@)([0-9a-f]{40})([^\\n]*)`, "gi");

// The latest release as { tag, sha }, the sha being the commit of its tag; null when none is published.
export async function latestRelease(kernel) {
  const api = async p => JSON.parse(await kernel.gh(['api', p], { timeout: 60_000, own: true }));
  const tag = (await api(`repos/${SPILLPROOF}/releases/latest`))?.tag_name;
  if (!tag) return null;
  let obj = (await api(`repos/${SPILLPROOF}/git/ref/tags/${encodeURIComponent(tag)}`))?.object;
  if (obj?.type === 'tag') obj = (await api(`repos/${SPILLPROOF}/git/tags/${obj.sha}`))?.object;
  return /^[0-9a-f]{40}$/.test(obj?.sha ?? '') ? { tag, sha: obj.sha } : null;
}

// The workflow text with every Spillproof step moved to the release; null when it has no step or every one is already there.
export function repin(text, { tag, sha }) {
  let moved = false, has = false;
  const out = String(text).replace(STEP, (all, head, old) => { has = true; if (old.toLowerCase() === sha) return all; moved = true; return `${head}${sha} # ${tag}`; });
  return has && moved ? out : null;
}
export const hasStep = text => new RegExp(STEP.source, 'i').test(String(text));

// A run still queued or running well past the grace never reports (a runner that never came): it holds the pull request blocked for good, so it counts as ended.
const staleRun = x => Date.now() - Date.parse(x.created_at ?? '') > PIN_GRACE_MS;

const why = e => String(e?.message ?? e ?? 'unknown').split('\n')[0].replace(/\s+/g, ' ').slice(0, 160);

// One repository: opens the pin pull request when a workflow is behind. Returns 'current', 'opened', 'pending' (a fresh one is already there), 'open' (an old one is there), 'missing' (no step) or 'failed'.
export async function pinOne(slug, rel, kernel, limiter, fail = () => {}) {
  let reported = false;
  const failed = r => { reported = true; fail(r); };
  const gh = (args, o) => kernel.gh(args, { timeout: 60_000, own: true, ...o });
  // A write takes its turn from the limiter; the kernel refuses one that does not (src/github-write.mjs).
  const send = (args, key) => write(limiter, writeKind('gh', args), `spillproof-pin:${slug}:${key}`, () => gh(args), { paced: false });
  const api = async (p, ...more) => JSON.parse(await gh(['api', p, ...more]));
  const info = await api(`repos/${slug}`), base = info.default_branch ?? 'main';
  const files = await api(`repos/${slug}/contents/.github/workflows?ref=${encodeURIComponent(base)}`).catch(e => { if (/\b404\b|not found/i.test(String(e?.message ?? e))) return []; throw e; });
  let steps = 0; const edits = [];
  for (const f of files.filter(x => /\.ya?ml$/i.test(x.name))) {
    const file = await api(`repos/${slug}/contents/${f.path}?ref=${encodeURIComponent(base)}`);
    const text = Buffer.from(file.content ?? '', 'base64').toString('utf8');
    if (hasStep(text)) steps++;
    const next = repin(text, rel);
    if (next) edits.push({ path: f.path, sha: file.sha, next });
  }
  if (!steps) return 'missing';
  if (!edits.length) return 'current';
  const branch = `spillproof-${rel.tag}`;
  const had = JSON.parse(await gh(['api', `repos/${slug}/pulls?state=open&head=${slug.split('/')[0]}:${branch}`]));
  // A pin pull request younger than the grace is on its way to merge: it is no fault, so it raises no alarm (every release made all repositories behind at once).
  // Nothing else merges a pin pull request (the first ones sat 7 hours with green checks), so each is armed to merge itself once its checks pass.
  // The merge method is one the repository allows: rebase when it does (or says nothing), else squash, else a merge commit.
  const method = info.allow_rebase_merge === false ? (info.allow_squash_merge === false ? '--merge' : '--squash') : '--rebase';
  const arm = async (number, fresh = false) => {
    if (!Number.isInteger(number)) return;
    // A repository whose settings the token cannot read shows no allowed method: a refusal of the method names the next one to try.
    const refused = e => /(rebase|squash) merg(es|ing) (is|are) not allowed|merge commits? (is|are) not allowed|merge method (rebase|squash|merge)\b[^.]*not allowed/i.test(String(e?.message ?? e));
    const merge = async extra => {
      const order = [method, ...['--rebase', '--squash', '--merge'].filter(m => m !== method)];
      for (const [i, m] of order.entries()) {
        try { return await send(['pr', 'merge', String(number), '-R', slug, m, ...extra], `merge:${number}:${extra.length}:${m}`); }
        catch (e) { if (!refused(e) || i === order.length - 1) throw e; }
      }
    };
    // A repository that refuses auto-merge (no required check: "clean status"; or the setting is off: "not allowed") merges the pull request now,
    // but only when GitHub reads it as clean, so a red or pending one is never merged here.
    try { await merge(['--auto']); } catch (e) {
      const clean = /clean status/i.test(String(e?.message ?? e)) || (await gh(['pr', 'view', String(number), '-R', slug, '--json', 'mergeStateStatus']).then(r => JSON.parse(r).mergeStateStatus === 'CLEAN', () => false));
      // A merge that fails is never silent: its reason goes to the caller, which words it in the alarm (a green pull request that stays open names why).
      if (clean) await merge([]).catch(e2 => failed(why(e2)));
      // A pull request younger than the grace has its checks running (or its mergeability still computed): that is no fault, the next pass merges it.
      else if (!fresh) failed(`${why(e)}; GitHub does not read it as clean`);
    }
  };
  if (had.length) {
    const fresh = !had[0].created_at || Date.now() - Date.parse(had[0].created_at) <= PIN_GRACE_MS;
    let told = false;
    await arm(had[0].number, fresh).catch(e => failed(why(e)));
    // An old pull request that armed without a refusal is still open: arming alone never moves it. Read why and act, so the alarm names the cause and a stuck one is repaired:
    // behind its base is brought up to date, one that is clean merges now, one in conflict is closed (the next pass opens a fresh one), any other state is named.
    if (!fresh && Number.isInteger(had[0].number) && !reported) {
      const n = String(had[0].number);
      const st = await gh(['pr', 'view', n, '-R', slug, '--json', 'mergeStateStatus']).then(r => JSON.parse(r).mergeStateStatus ?? 'UNKNOWN', () => 'UNKNOWN');
      const act = async args => { try { await send(args, `${args[1]}:${n}`); return true; } catch (e) { failed(why(e)); return false; } };
      // A repair just made is the step working, not a fault: it raises nothing, and the next pass reads the result (a rerun happens once per run, an update changes the state).
      if (st === 'BEHIND') { if (await act(['pr', 'update-branch', n, '-R', slug])) told = true; }
      else if (st === 'DIRTY') { if (await act(['pr', 'close', n, '-R', slug, '--delete-branch'])) failed('it had a conflict and is closed; a fresh one opens next pass'); }
      else if (st === 'CLEAN') { if (await act(['pr', 'merge', n, '-R', slug, method])) told = true; }
      else {
        // A required check that died before any step ran (a runner that could not download an action) never recovers by itself: the pull request stays BLOCKED for good.
        // Each failed run of the pin branch is run again once (attempt 1 only), so a check that fails twice is named and a real fault is never retried every hour.
        // The attempt number is not a field of `gh run list`: the Actions API gives it as run_attempt (a refused field once hid every rerun behind the catch).
        const runs = await gh(['api', `repos/${slug}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=20`]).then(r => JSON.parse(r)?.workflow_runs, () => []);
        const all = (Array.isArray(runs) ? runs : []).filter(x => ['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required'].includes(x.conclusion) && Number.isInteger(x.id));
        // A rerun runs the merge commit of the first attempt, so it keeps the test code of the day the pull request opened: a flaky test fixed on the default branch since
        // then fails every attempt again (a load test, fixed hours after the pin pull request opened, failed all three attempts of three pin pull requests).
        // A pull request with a failed check whose branch is behind the default branch is brought up to date instead: its checks start new on today's code, and no attempt is spent.
        const behind = all.length ? await gh(['api', `repos/${slug}/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}`]).then(r => Number(JSON.parse(r)?.behind_by) || 0, () => 0) : 0;
        if (behind > 0 && await act(['pr', 'update-branch', n, '-R', slug])) return 'pending';
        // A rerun that dies at "Set up job" again (an action that cannot be downloaded) leaves the pull request blocked for good: no check ever ran on it, and a rerun cannot change that.
        // Such a pull request is closed with its branch, so the next pass opens a fresh one whose checks start new.
        const jobsOf = async x => (await gh(['api', `repos/${slug}/actions/runs/${x.id}/jobs`]).then(r => JSON.parse(r)?.jobs, () => []) ?? []);
        const dead = async x => (await jobsOf(x)).some(j => j.conclusion === 'failure' && (j.steps ?? []).find(t => t.conclusion === 'failure')?.name === 'Set up job');
        const stuck = [];
        for (const x of all.filter(x => Number(x.run_attempt ?? 1) > 1)) if (await dead(x)) stuck.push(x);
        // A check that failed inside a step may be a flaky test that also fails on the default branch: each such run is run again once an hour, up to PIN_ATTEMPTS attempts,
        // so a flake clears by itself and a real fault is named after the last attempt, never retried for ever.
        let again = 0;
        if (!stuck.length) for (const x of all.filter(x => Number(x.run_attempt ?? 1) < PIN_ATTEMPTS)) { try { await send(['run', 'rerun', String(x.id), '-R', slug, '--failed'], `rerun:${x.id}:${x.run_attempt ?? 1}`); again++; } catch (e) { failed(why(e)); } }
        // The alarm names the check that keeps failing, so the cause is read from it and not looked for.
        const named = async () => { const x = all.find(y => Number(y.run_attempt ?? 1) >= PIN_ATTEMPTS) ?? all[0]; if (!x) return ''; const j = (await jobsOf(x)).filter(j => j.conclusion === 'failure' && j.name !== 'ci'); return j.length ? `; its check ${j.map(q => `${q.name}${(q.steps ?? []).find(t => t.conclusion === 'failure')?.name ? ` (step ${(q.steps ?? []).find(t => t.conclusion === 'failure').name})` : ''}`).join(', ')} failed${x.run_attempt > 1 ? ` after ${x.run_attempt} attempts` : ''}` : ''; };
        // Jobs that were cancelled or timed out and none that failed in a step, once every attempt is spent.
        const lost = again || !all.length ? [] : await (async () => { const js = (await Promise.all(all.map(jobsOf))).flat(); return js.some(j => j.name !== 'ci' && j.conclusion === 'failure') ? [] : js.filter(j => j.name !== 'ci' && ['cancelled', 'timed_out'].includes(j.conclusion)); })();
        if (stuck.length) { if (await act(['pr', 'close', n, '-R', slug, '--delete-branch'])) failed('its check died before any step ran, again after a rerun; it is closed and a fresh one opens next pass'); }
        // A pull request on which no check ever started (the branch has no run at all) stays BLOCKED for good: a required check never reports. It is closed with its branch so the next pass opens a fresh one whose checks start new.
        else if (!again && Array.isArray(runs) && !runs.length) { if (await act(['pr', 'close', n, '-R', slug, '--delete-branch'])) failed('no check ever ran on it; it is closed and a fresh one opens next pass'); }
        else if (again) told = true;
        // Every attempt is spent and the check was cancelled or timed out (a runner that never came, a job cut at its limit), never failed in a step: no rerun can change it,
        // and the alarm used to name nothing because it listed only failed jobs. It is closed with its branch, so the next pass opens a fresh one whose checks start new.
        else if (lost.length) { if (await act(['pr', 'close', n, '-R', slug, '--delete-branch'])) failed(`its check ${lost.map(j => j.name).join(', ')} was ${lost[0].conclusion === 'timed_out' ? 'cut at its time limit' : 'cancelled'} on every attempt; it is closed and a fresh one opens next pass`); }
        // Runs finished and none failed, yet GitHub still reads it as blocked: the required check never reported on this branch (a run that does not carry its name).
        // Nothing to run again, so it is closed with its branch and the next pass opens a fresh one whose checks start new, instead of raising the alarm every hour.
        else if (!all.length && Array.isArray(runs) && runs.length && runs.every(x => x.status === undefined || x.status === 'completed' || staleRun(x)) && st === 'BLOCKED') { if (await act(['pr', 'close', n, '-R', slug, '--delete-branch'])) failed('its runs all passed but the required check never reported; it is closed and a fresh one opens next pass'); }
        else if (!reported) failed(`GitHub reads it as ${st}: its checks are not passing or never reported${await named()}`);
      }
    }
    if (told) return 'pending';
    return had.some(x => !x.created_at || Date.now() - Date.parse(x.created_at) > PIN_GRACE_MS) ? 'open' : 'pending';
  }
  const tip = (await api(`repos/${slug}/git/ref/heads/${encodeURIComponent(base)}`)).object.sha;
  await send(['api', `repos/${slug}/git/refs`, '-f', `ref=refs/heads/${branch}`, '-f', `sha=${tip}`], 'ref').catch(e => { if (!/already exists|422/i.test(String(e?.message ?? e))) throw e; });
  const put = (e, sha, key) => send(['api', '-X', 'PUT', `repos/${slug}/contents/${e.path}`, '-f', `message=Move the Spillproof step to ${rel.tag}`, '-f', `content=${Buffer.from(e.next).toString('base64')}`, '-f', `sha=${sha}`, '-f', `branch=${branch}`], key);
  for (const e of edits) {
    try { await put(e, e.sha, `put:${e.path}`); }
    catch (err) {
      // A file that changed between the read and the write is refused as a stale sha: its sha on the pin branch is read again and the write is sent once more.
      if (!/does not match|\b409\b/i.test(String(err?.message ?? err))) throw err;
      const fresh = await api(`repos/${slug}/contents/${e.path}?ref=${encodeURIComponent(branch)}`);
      const now = Buffer.from(fresh.content ?? '', 'base64').toString('utf8');
      const next = repin(now, rel);
      if (next === null) continue; // the branch already holds the pin
      await put({ ...e, next }, fresh.sha, `put:${e.path}:retry`);
    }
  }
  const pr = await send(['api', `repos/${slug}/pulls`, '-f', `title=Move the Spillproof step to ${rel.tag}`, '-f', `head=${branch}`, '-f', `base=${base}`, '-f', `body=Pins the Spillproof step to the commit of its ${rel.tag} release.\n\nKind: fix`], 'pull');
  await arm(Number(JSON.parse(pr || '{}').number), true).catch(e => failed(why(e)));
  return 'opened';
}

// The hourly step: reads the latest release once, then each public repository, opening pin pull requests for those behind and
// raising or clearing one alarm line each. A repository that fails raises an alarm with its reason (an alarm it has stays); the next good pass clears it. Returns { opened, behind, failed }, failed naming each repository that could not be moved.
function clearLimitAlarms(db) {
  for (const a of db.alarms()) if (a.key.startsWith('spillproof-pin:') && /could not be moved: .*rate limit/i.test(a.text ?? '')) db.clearAlarm(a.key);
}

export async function watchPins(db, { kernel, pin = pinOne, limiter, log = m => console.error(m) } = {}) {
  const out = { opened: [], behind: [], failed: [] };
  let rel, slugs, whole;
  try {
    rel = await latestRelease(kernel);
    if (!rel) { log('spillproof pins: no release could be read'); return out; }
    const list = await listOwned(kernel);
    if (!list) { log('spillproof pins: the repository list has no owner login'); return out; }
    ({ slugs, whole } = list);
  } catch (e) { log(`spillproof pins: the release or the list could not be read: ${why(e)}`); if (isRateFault(e)) clearLimitAlarms(db); return out; }
  const seen = new Set();
  for (const slug of slugs) {
    if (seen.has(slug.toLowerCase()) || slug.toLowerCase() === SPILLPROOF.toLowerCase()) continue;
    seen.add(slug.toLowerCase());
    let state, unmerged = '';
    try { state = await pin(slug, rel, kernel, limiter, r => { unmerged = r; }); }
    catch (e) {
      // A repository that fails keeps the alarm it has (it may be behind); with none, it gets one that names the reason.
      const reason = why(e);
      log(`spillproof pins: ${slug} could not be moved: ${reason}`);
      out.failed.push(slug);
      // A spent GitHub limit passes by itself and hits every repository alike: it raises no alarm (it raised one per repository each hour) and ends the pass, which runs again next hour.
      if (isRateFault(e)) { whole = false; break; }
      if (!db.alarms().some(a => a.key === pinAlarmKey(slug))) db.alarm({ key: pinAlarmKey(slug), text: `${slug}: its Spillproof step could not be moved: ${reason}` });
      continue;
    }
    if (state === 'current') { db.clearAlarm(pinAlarmKey(slug)); continue; }
    out.behind.push(slug);
    if (state === 'opened') out.opened.push(slug);
    // A pull request just opened or still fresh is the step working: it raises nothing, and an alarm it already has stays until the pin is current.
    if (state === 'opened' || state === 'pending') continue;
    db.alarm({ key: pinAlarmKey(slug), text: `${slug}: ${state === 'missing' ? 'no Spillproof step in a workflow' : `its Spillproof step is behind ${rel.tag}${unmerged ? ` (its pin pull request did not merge: ${unmerged})` : ''}`}` });
  }
  // An alarm that only says the GitHub limit stopped the step is stale once a pass has gone on: the limit passed by itself. (An alarm raised before the limit rule stays on the board until this clears it.)
  clearLimitAlarms(db);
  if (whole) for (const a of db.alarms()) if (a.key.startsWith('spillproof-pin:') && !seen.has(a.key.slice(15))) db.clearAlarm(a.key);
  return out;
}
