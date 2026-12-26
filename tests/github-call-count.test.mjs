// One busy hour of GitHub calls, counted: 43 repositories, 45 pull requests that wait and 50 merges in 10 of them, a push by someone
// else now and then in three more, the rest quiet. The real kernel, adapter, controller, merge steps, GitHub poll, runner watch and
// hourly checks run on a stand-in GitHub that answers as GitHub does: each answer has an ETag of that token and that body (a file's or
// folder's: of what it holds), a "not modified" answer costs nothing, a "not found" always costs one, every answer says what is left of
// the token's hour, and the repository inside an answer changes with every push. The engine starts again every 12 minutes, as it does
// while it updates itself, and each start is lent a new token. git is a stand-in too: once each
// repository has a checkout, as the engine's settings give it, and once none has, so every look goes to GitHub: the dearest case. What one process keeps in a module (the look at each pull request, adapters/github.mjs `looks`) lives
// through these starts, which a real start ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { github, lender } from '../adapters/github.mjs';
import { createKernel, CALLS_KEY } from '../src/github-kernel.mjs';
import { writeLimiter } from '../src/pr-limit.mjs';
import { watchRequired, lookMain } from '../src/main-red.mjs';
import { githubPoll } from '../src/github-poll.mjs';
import { runnerFallback } from '../src/runner-fallback.mjs';
import { watchClonometer } from '../src/clonometer-check.mjs';
import { keptFacts } from '../src/kept-facts.mjs';
import { CLONOMETER_ACTION } from '../src/clonometer-check.mjs';

const START = Date.UTC(2026, 11, 24, 12), MIN = 60_000, STEP = 10_000, LIMIT = 5000;
const REPOS = 43, BUSY = 10, PUSHED = 3, AT_START = 45, ALL = 50, RESTART = 12 * MIN;
let t = START;
const iso = at => new Date(at).toISOString();
const hash = text => createHash('sha1').update(text).digest('hex');

// ----- the stand-in: commits, pull requests and one CI run for each pushed commit -----
function standIn(checkouts) {
  let ids = 1000, made = 0;
  const commits = new Map(), repos = [], unknown = [], sent = { all: 0, free: 0, by: new Map() }, left = new Map();
  const commit = (parents, message, files, ci, at = t) => {
    const sha = hash(`commit ${made++}`), id = ids++;
    commits.set(sha, { sha, parents, message, files, at, run: ci ? { id, from: at, takes: ci } : null });
    return sha;
  };
  // A main with a past: one checked commit, then for every third repository a push of four more that started no check.
  const past = i => { let at = commit([], 'first', [], 1, START - 300 * MIN); if (i % 3 === 0) for (let n = 0; n < 4; n++) at = commit([at], 'docs', [], 0, START - (240 - n) * MIN); return at; };
  const ancestor = (a, b) => { const seen = [b]; for (let i = 0; i < seen.length; i++) { if (seen[i] === a) return true; for (const p of commits.get(seen[i]).parents) if (!seen.includes(p)) seen.push(p); } return false; };
  const ciTime = n => (3 + (n * 7) % 6) * MIN;
  for (let i = 0; i < REPOS; i++) repos.push({ slug: `o/r${i}`, strict: i % 2 === 0, flows: i % 5 !== 4, main: past(i), pulls: new Map(), branches: new Set(), pushed: t, next: 1, merges: 0 });

  const runState = run => (t >= run.from + run.takes ? { status: 'completed', conclusion: 'success' } : { status: t >= run.from + 20_000 ? 'in_progress' : 'queued', conclusion: null });
  const passed = sha => runState(commits.get(sha).run).status === 'completed';
  const behind = (r, p) => !ancestor(r.main, p.head);
  const ready = (r, p) => passed(p.head) && !(r.strict && behind(r, p));
  function merge(r, p) {
    r.main = commit([r.main], `${p.title} (#${p.number})`, p.files, ciTime(p.number));
    Object.assign(p, { open: false, merged: true, sha: r.main, updated: t, auto: null });
    r.pushed = t; r.merges++;
  }
  // GitHub's own automatic merge.
  const advance = () => { for (const r of repos) for (const p of r.pulls.values()) if (p.open && p.auto && ready(r, p)) merge(r, p); };

  function openPull(r, ticket, sofar = 0) {
    const number = r.next++, branch = `of/${ticket}`;
    const head = commit([r.main], `work of ${ticket}`, [`src/${ticket}.mjs`], ciTime(number + repos.indexOf(r)));
    commits.get(head).run.from -= sofar;
    r.pulls.set(number, { number, branch, head, local: head, title: `Change ${ticket}`, files: [`src/${ticket}.mjs`], open: true, merged: false, sha: null, auto: null, updated: t, computedFor: null });
    r.branches.add(branch); r.pushed = t;
    return number;
  }

  // Someone else's push of three commits: the checks run for the last one only.
  function push(r) {
    r.main = commit([r.main], 'work', ['a'], 0); r.main = commit([r.main], 'work', ['b'], 0); r.main = commit([r.main], 'work', ['c'], 3 * MIN);
    r.pushed = t;
  }

  // ----- the answers -----
  const repoBody = r => ({ full_name: r.slug, private: false, fork: false, archived: false, default_branch: 'main', created_at: iso(START - 900 * MIN), pushed_at: iso(r.pushed), updated_at: iso(r.pushed), open_issues_count: [...r.pulls.values()].filter(p => p.open).length, allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false });
  const pullBody = (r, p) => ({
    number: p.number, html_url: `https://github.com/${r.slug}/pull/${p.number}`, state: p.open ? 'open' : 'closed', title: p.title, updated_at: iso(p.updated), auto_merge: p.auto, merge_commit_sha: p.sha,
    head: { ref: p.branch, sha: p.head, repo: repoBody(r) }, base: { ref: 'main', sha: commits.get(p.head).parents.at(-1), repo: repoBody(r) },
  });
  // GitHub works out whether a pull request merges after it is first asked, again after each move of main.
  function onePull(r, p) {
    const known = p.open && p.computedFor === r.main;
    p.computedFor = r.main;
    return { ...pullBody(r, p), merged: p.merged, changed_files: p.files.length, mergeable: known ? true : null,
      mergeable_state: !known ? 'unknown' : r.strict && behind(r, p) ? 'behind' : passed(p.head) ? 'clean' : 'blocked' };
  }
  const runBody = (r, c) => ({ id: c.run.id, name: 'ci', path: '.github/workflows/ci.yml', head_sha: c.sha, ...runState(c.run), created_at: iso(c.at), html_url: `https://github.com/${r.slug}/actions/runs/${c.run.id}` });
  const checkBody = (r, c) => ({ id: c.run.id * 10, name: 'test', ...runState(c.run), started_at: iso(c.at), details_url: `https://github.com/${r.slug}/actions/runs/${c.run.id}/job/${c.run.id * 10}`, app: { slug: 'github-actions' } });
  const reachable = r => {
    const list = [r.main, ...[...r.pulls.values()].flatMap(p => { const out = []; for (let at = p.head; at && !ancestor(at, r.main); at = commits.get(at).parents[0]) out.push(at); return out; })];
    for (let at = r.main; commits.get(at).parents.length; at = commits.get(at).parents[0]) list.push(commits.get(at).parents[0]);
    return [...new Set(list)].map(s => commits.get(s)).filter(c => c.run).sort((a, b) => b.run.id - a.run.id);
  };
  const shaOf = (r, ref) => (ref === 'main' ? r.main : commits.has(ref) ? ref : [...r.pulls.values()].find(p => p.branch === ref)?.head);
  const history = (r, ref, n) => { const out = []; for (let at = shaOf(r, ref); at && out.length < n; at = commits.get(at).parents[0]) out.push({ sha: at, commit: { message: commits.get(at).message, committer: { date: iso(commits.get(at).at) } } }); return out; };
  function compare(r, a, b) {
    const from = shaOf(r, a), to = shaOf(r, b), added = [];
    for (let at = to; at && !ancestor(at, from); at = commits.get(at).parents[0]) added.push(commits.get(at));
    const status = from === to ? 'identical' : ancestor(from, to) ? 'ahead' : ancestor(to, from) ? 'behind' : 'diverged';
    return { status, files: [...new Set(added.flatMap(c => c.files))].map(filename => ({ filename })), commits: added.reverse().map(c => ({ sha: c.sha, commit: { message: c.message } })) };
  }

  // [status, body] of one REST request.
  function route(method, url, token) {
    const [path, query = ''] = url.split('?'), q = new URLSearchParams(query);
    if (path === 'user') return [200, { login: 'o' }];
    if (path.startsWith('user/memberships/orgs')) return [200, []];
    const m = /^repos\/(o\/r\d+)(?:\/(.*))?$/.exec(path), r = m && repos.find(x => x.slug === m[1]), rest = m?.[2] ?? '';
    const none = [404, { message: 'Not Found' }];
    if (!r) return null;
    let x;
    if (!rest) return [200, repoBody(r)];
    if (rest === 'rules/branches/main') return [200, [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: r.strict, required_status_checks: [{ context: 'test' }] } }]];
    // Files and folders; a repository without workflows answers "not found". The app of the pool has no access to the variables.
    const file = path => ({ name: path.split('/').at(-1), path, download_url: `https://raw.example/${r.slug}/${path}?token=${token}` });
    if (rest === 'contents/.github/workflows') return r.flows ? [200, ['ci.yml', 'lint.yml', 'clones.yml'].map(n => file(`.github/workflows/${n}`))] : none;
    if ((x = /^contents\/(.+)$/.exec(rest))) return [200, { ...file(x[1]), content: Buffer.from(x[1].endsWith('clones.yml') ? `uses: ${CLONOMETER_ACTION}@v1` : 'on: push').toString('base64') }];
    if (rest === 'readme') return [200, { ...file('README.md'), content: Buffer.from('badges/clones.json').toString('base64') }];
    if (/^actions\/variables/.test(rest) && token !== 'login') return [403, { message: 'Resource not accessible by integration' }];
    if (rest === 'actions/variables') return [200, { total_count: 0, variables: [] }];
    if (rest === 'actions/variables/CI_RUNNER') return none;
    if (rest === 'actions/workflows/clones.yml/runs') return [200, { total_count: 1, workflow_runs: [{ id: 1, conclusion: 'success' }] }];
    if (rest === 'pulls') {
      const all = [...r.pulls.values()].sort((a, b) => b.number - a.number);
      if (q.get('state') === 'closed') return [200, all.filter(p => p.merged).sort((a, b) => b.updated - a.updated).map(p => ({ ...pullBody(r, p), merged_at: iso(p.updated) }))];
      return [200, (q.get('state') === 'all' ? all : all.filter(p => p.open)).map(p => ({ ...pullBody(r, p), created_at: iso(START - 30 * MIN) }))];
    }
    if ((x = /^pulls\/(\d+)$/.exec(rest))) return [200, onePull(r, r.pulls.get(Number(x[1])))];
    if ((x = /^pulls\/(\d+)\/files$/.exec(rest))) return [200, r.pulls.get(Number(x[1])).files.map(filename => ({ filename }))];
    if ((x = /^pulls\/(\d+)\/update-branch$/.exec(rest)) && method === 'PUT') {
      const p = r.pulls.get(Number(x[1]));
      p.head = commit([p.head, r.main], `Merge branch 'main' into ${p.branch}`, [], ciTime(p.number + repos.indexOf(r)));
      p.updated = t; r.pushed = t;
      return [202, { message: 'Updating pull request branch.' }];
    }
    if ((x = /^commits\/([^/]+)\/check-runs$/.exec(rest))) {
      const c = commits.get(shaOf(r, x[1])), runs = c?.run ? [checkBody(r, c)].filter(k => !q.get('check_name') || k.name === q.get('check_name')) : [];
      return [200, { total_count: runs.length, check_runs: runs }];
    }
    if ((x = /^commits\/([^/]+)\/status$/.exec(rest))) return [200, { state: 'pending', sha: shaOf(r, x[1]), total_count: 0, statuses: [] }];
    if ((x = /^commits\/([0-9a-f]{40})\/pulls$/.exec(rest))) return [200, [...r.pulls.values()].filter(p => p.sha === x[1]).map(p => pullBody(r, p))];
    if ((x = /^commits\/([0-9a-f]{40})$/.exec(rest))) return [200, { sha: x[1], files: commits.get(x[1]).files.map(filename => ({ filename })) }];
    if (rest === 'commits') return [200, history(r, q.get('sha'), Number(q.get('per_page') ?? 30))];
    if ((x = /^compare\/(.+)\.\.\.(.+)$/.exec(rest))) return [200, compare(r, x[1], x[2])];
    if (rest === 'actions/runs') {
      const sha = q.get('head_sha'), want = q.get('status'), list = reachable(r).filter(c => (!sha || c.sha === sha) && (!want || runState(c.run).status === want)).slice(0, Number(q.get('per_page') ?? 30));
      return [200, { total_count: list.length, workflow_runs: list.map(c => ({ ...runBody(r, c), updated_at: iso(Math.min(t, c.run.from + c.run.takes)) })) }];
    }
    if (/^actions\/runs\/\d+\/timing$/.test(rest)) return [200, { run_duration_ms: 3 * MIN, billable: { UBUNTU: { total_ms: 3 * MIN } } }];
    if ((x = /^git\/ref\/heads\/(.+)$/.exec(rest))) return r.branches.has(x[1]) ? [200, { ref: `refs/heads/${x[1]}` }] : none;
    if ((x = /^git\/refs\/heads\/(.+)$/.exec(rest)) && method === 'DELETE') { r.branches.delete(x[1]); r.pushed = t; return [204, null]; }
    if (rest === 'issues') return [200, [...r.pulls.values()].map(p => ({ number: p.number, pull_request: {}, created_at: iso(START - 30 * MIN), updated_at: iso(p.updated) })).sort((a, b) => b.number - a.number)];
    if (rest === 'issues/comments' || rest === 'releases') return [200, []];
    return null;
  }

  // ----- gh, as the kernel runs it -----
  const spend = token => {
    let b = left.get(token);
    if (!b) left.set(token, b = { remaining: LIMIT });
    b.remaining--;
    return b;
  };
  async function gh(args, token) {
    if (args[0] === 'repo') { spend(token); sent.all++; return JSON.stringify(repos.slice(0, 25).map(r => ({ nameWithOwner: r.slug }))); }
    if (args[0] === 'pr') {
      spend(token); sent.all++;
      const r = repos.find(x => x.slug === args[args.indexOf('--repo') + 1]), p = r.pulls.get(Number(args[2]));
      if (args[1] === 'merge' && args.includes('--disable-auto')) { p.auto = null; p.updated = t; return ''; }
      if (args[1] === 'merge') {
        if (args[args.indexOf('--match-head-commit') + 1] !== p.head) throw new Error('gh exited 1: GraphQL: Head branch was modified. Review and try the merge again.');
        if (ready(r, p)) merge(r, p);
        else if (args.includes('--auto')) { p.auto = { merge_method: 'squash' }; p.updated = t; }
        else throw new Error('gh exited 1: Pull request is not mergeable');
        return '';
      }
      unknown.push(args.join(' '));
      return '';
    }
    let method = 'GET', url = null, etag = null, include = false;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '-H') etag = /^If-None-Match: (.*)$/.exec(args[++i])?.[1] ?? etag;
      else if (args[i] === '-X') method = args[++i];
      else if (args[i] === '-f') i++;
      else if (args[i] === '-i') include = true;
      else url ??= args[i];
    }
    const answer = route(method, url, token);
    if (!answer) unknown.push(`${method} ${url}`);
    const [status, data] = answer ?? [404, { message: 'Not Found' }];
    const body = data === null ? '' : JSON.stringify(data), tag = /\/contents\//.test(url) ? `"${hash(body.replaceAll(token, ''))}"` : `W/"${hash(`${token}\n${body}`)}"`;
    const free = method === 'GET' && status === 200 && etag === tag;
    sent.all++;
    if (free) sent.free++;
    else { const k = `${method} ${status} ${url.replace(/^repos\/o\/r\d+/, '').replace(/[0-9a-f]{40}/g, '<sha>').replace(/\/\d+/g, '/<n>').replace(/head=[^&]*/, 'head=<b>')}`; sent.by.set(k, (sent.by.get(k) ?? 0) + 1); }
    const b = free ? left.get(token) ?? { remaining: LIMIT } : spend(token);
    const code = free ? 304 : status;
    const head = [`HTTP/2.0 ${code} X`, `Etag: ${tag}`, `X-Ratelimit-Remaining: ${b.remaining}`, `X-Ratelimit-Reset: ${(START + 60 * MIN) / 1000}`, 'X-Ratelimit-Resource: core'];
    const out = include ? [...head, '', free ? '' : body].join('\n') : body;
    if (code >= 300) throw Object.assign(new Error(`gh exited 1: gh: ${code === 403 ? data.message : ''} (HTTP ${code})`), { out, err: `gh: ${code === 403 ? data.message : ''} (HTTP ${code})` });
    return out;
  }
  // gh and the token pool, as the kernel and its lenders run them. A lent token is a new one each time and lasts an hour.
  let leases = 0;
  const run = async (cmd, args, opts = {}) => {
    if (cmd === 'gh') return gh(args, opts.env?.GH_TOKEN ?? 'login');
    if (args[0] === 'report') return '';
    const token = `${args[1]}-${++leases}`;
    return JSON.stringify({ secret: token, lease: token, lease_ends_at: iso(t + 60 * MIN) });
  };

  // ----- git in a checkout: only what a merge reads about the engine's own branch -----
  const git = r => async (cmd, args) => {
    const [a, b, c, d] = args, of = ref => (ref.startsWith('refs/remotes/') ? r.main : ref);
    // The commits of `to` that `from` lacks, newest first.
    const only = (from, to) => { const seen = [of(to)]; for (let i = 0; i < seen.length; i++) for (const p of commits.get(seen[i]).parents) if (!seen.includes(p)) seen.push(p); return seen.filter(x => !ancestor(x, of(from))).map(x => commits.get(x)); };
    if (a === 'remote') return `https://github.com/${r.slug}.git\n`;
    if (a === 'ls-remote') return `${r.main}\trefs/heads/main\n`;
    if (a === 'cat-file') return '';
    if (a === 'diff' && b === '--name-status') return [...new Set(only(...args.at(-1).split('...')).flatMap(x => x.files))].map(x => `M\0${x}\0`).join('');
    if (a === 'log' && b === '-z') return only(...args.at(-1).split('..')).reverse().map(x => `${x.sha}\n${x.message}\0`).join('');
    if (a === 'rev-list') return only(...args.at(-1).split('..')).slice(0, b === '-n' ? Number(c) : undefined).map(x => `${x.sha}\n`).join('');
    if (a === 'rev-parse' && b === '--is-shallow-repository') return `${!checkouts}\n`;
    if (a === 'rev-parse' && b === '--verify') return `${[...r.pulls.values()].find(p => `refs/heads/${p.branch}` === c)?.local ?? ''}\n`;
    if (a === 'rev-parse' && b.endsWith('^@')) return commits.get(b.slice(0, -2)).parents.join('\n');
    if (a === 'rev-parse' && b.endsWith('^{tree}')) return `tree-${b.slice(0, -7)}\n`;
    if (a === 'fetch') return '';
    if (a === 'merge-base') { if (ancestor(of(c), of(d))) return ''; throw Object.assign(new Error('git exited 1'), { code: 1 }); }
    if (a === 'merge-tree') return `tree-${[...commits.values()].find(x => x.parents[0] === c && x.parents[1] === d)?.sha}\n`;
    if (a === 'ls-tree') return '.github/workflows/ci.yml\n';
    if (a === 'show') return 'on:\n  pull_request:\n';
    unknown.push(`${cmd} ${args.join(' ')}`);
    return '';
  };
  return { repos, run, git, openPull, push, advance, unknown, sent, leases: () => leases };
}

// Lines of other goals wait on GitHub: 32 on a merge, 13 on a release, 6 on a finished check, spread over all the repositories.
const proofs = [['pr-merged', 32], ['release-published', 13], ['ci-finished', 6]].flatMap(([event, n]) => Array.from({ length: n }, (_, i) =>
  [`W-${event}-${i}`, [{ line: 1, state: 'open', mark: { since: START }, proof: { trigger: { type: 'event', event }, source: { repo: `o/r${(i * 3) % REPOS}` } } }]]));

// most: the counted calls of the hour, a little over what was measured on 2026-12-25 (2,535 and 2,782). Before the kept facts and the
// quiet repositories the same two hours counted 5,696 and 5,938.
for (const { name, checkouts, most } of [{ name: 'a checkout of each', checkouts: true, most: 2700 }, { name: 'no checkout', checkouts: false, most: 2950 }])
test(`a busy hour of 43 repositories (${name}), 45 waiting pull requests and 50 merges, with a new sign-in every 12 minutes`, { timeout: 600_000 }, async t_ => {
  const clock = Date.now, keepDir = mkdtempSync(join(tmpdir(), 'of-calls-'));
  Date.now = () => t;
  t = START;
  t_.after(() => { Date.now = clock; rmSync(keepDir, { recursive: true, force: true }); });
  const gh = standIn(checkouts);
  const db = open(':memory:', { now: () => t });
  const watchedDb = { ...db, proofLines: () => proofs, ticket: id => (String(id).startsWith('W-') ? { id, intent: 'open', stage: 'open' } : db.ticket(id)) };
  const repos = () => Object.fromEntries(gh.repos.map((r, i) => [`r${i}`, { github: r.slug, ...(i === 0 && { requiredCheck: 'test' }) }]));
  const facts = keptFacts(db, { now: () => t });
  // As the engine makes them (src/engine.mjs): a new adapter for each look at a ticket.
  let kernel, lendMerge, poll, runner;
  const hubOf = r => github({ repo: r.slug, cwd: `/x/${r.slug}`, run: gh.git(r), kernel, facts, mergeToken: lendMerge, limiter: writeLimiter(db), limits: { unknownMs: 1 } });
  const repoOf = name => gh.repos[Number(name.slice(1))];
  const hubs = [];
  // A start of the engine: what lived in memory is gone, and the pool lends new tokens.
  async function start() {
    kernel?.close();
    const lend = lender({ lend: ['pool', 'lend', 'read'], report: ['pool', 'report'], run: gh.run, now: () => t });
    lendMerge = lender({ lend: ['pool', 'lend', 'merge'], run: gh.run, now: () => t });
    kernel = createKernel({ run: gh.run, lend, lendMerge, db, keepDir, now: () => t, log: () => {} });
    hubs.splice(0, Infinity, ...gh.repos.map(hubOf));
    poll = githubPoll(watchedDb, { repos, kernel, now: () => t });
    runner = runnerFallback(db, { repos, kernel, now: () => t });
    for (const hub of hubs) await lookMain({ db, hub, first: true, now: () => t, repoKey: hub.slug.slice(2) });
  }
  // The engine has run before this hour: its first start is ten minutes earlier.
  t = START - 10 * MIN;
  await start(); await poll.pass(); await runner.pass(); await watchRequired(db, hubs);
  t = START;
  gh.sent.all = gh.sent.free = 0; gh.sent.by.clear();
  await start();
  const adapters = { github: hubs[0], githubs: hubs, githubFor: ticket => ({ ...hubOf(repoOf(ticket.repo)), groupOpen: undefined }) };
  // The stand-in does not model the branches of a group check, so merges here are single ones; tests/merge-group.test.mjs holds the groups.
  const { code: steps, waits } = builtins(adapters);
  const code = {
    ...steps,
    opened: ({ db, run, ticket }) => {
      const r = repoOf(ticket.repo), n = Number(ticket.id.split('-')[1]);
      db.setPr(run, gh.openPull(r, ticket.id, n <= AT_START ? (n % 3) * MIN : 0));
      return true;
    },
  };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'arm', kind: 'code', run: 'github.pr.arm' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 80 }], slots: 80, runbooks, code, waits, adapters });
  const file = n => db.upsertTicket({ id: `A-${n}`, source: 'test', job: 'ship', outcome: `A-${n}`, intent: 'open', repo: `r${(n - 1) % BUSY}` });
  const turn = async () => { await c.tick(); await c.settle(); };

  let filed = 0;
  while (filed < AT_START) file(++filed);
  let waited = 0;
  for (let step = 1; step <= (60 * MIN) / STEP - 1; step++) {
    t = START + step * STEP;
    if (filed < ALL && step % 24 === 0) file(++filed); // a new one every 4 minutes
    if (step % 90 === 45) for (let i = 0; i < PUSHED; i++) gh.push(gh.repos[BUSY + i]); // every 15 minutes
    gh.advance();
    if ((step * STEP) % RESTART === 0) await start();
    if (step % 3 === 0) { await poll.pass(); await runner.pass(); }
    // Once an hour each (bin/of.mjs): the required checks, the clone counters and the stray pull requests.
    if (step === 3) await watchRequired(db, hubs);
    if (step === 6) await watchClonometer(db, hubs, { kernel });
    if (step === 9) for (const hub of hubs) await hub.openPrs('of/');
    await turn();
    if (step === 1) waited = db.runsIn('waiting').length;
  }

  const counts = kernel.counts();
  kernel.close();
  const by = JSON.parse(db.kv(`${CALLS_KEY}${counts.hour}`));
  const rows = Object.entries(by).sort((a, b) => (b[1].calls - b[1].notModified) - (a[1].calls - a[1].notModified) || a[0].localeCompare(b[0]));
  const width = Math.max(...rows.map(([k]) => k.length));
  const line = (name, calls, free) => `${name.padEnd(width)}  ${String(calls).padStart(6)}  ${String(free).padStart(12)}  ${String(calls - free).padStart(7)}`;
  const done = db.tickets().flatMap(x => db.runsOf(x.id)).flatMap(x => db.runSteps(x.id)).filter(x => x.state === 'done').length;
  console.log([`${'action|sign-in'.padEnd(width)}   calls  not modified  counted`, ...rows.map(([k, v]) => line(k, v.calls, v.notModified)), line('total', counts.total, counts.notModified),
    'the dearest addresses:', ...[...gh.sent.by].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => `${String(n).padStart(6)}  ${k}`),
    `${done} finished steps: ${(counts.counted / done).toFixed(1)} counted calls for each`].join('\n'));

  const pulls = gh.repos.flatMap(r => [...r.pulls.values()]);
  assert.deepEqual(gh.unknown, [], 'the stand-in answered every request');
  assert.ok(gh.leases() >= 5, 'the sign-in changed at each start');
  assert.equal(waited, AT_START, `${AT_START} pull requests wait`);
  assert.deepEqual(pulls.filter(p => p.open).map(p => p.title), [], 'every armed green pull request merged');
  assert.equal(gh.repos.reduce((n, r) => n + r.merges, 0), ALL);
  assert.equal(db.tickets().filter(x => x.stage === 'done').length, ALL, 'and every run saw its merge');
  assert.equal(counts.total, gh.sent.all, 'the kernel counts every request GitHub got');
  assert.equal(counts.notModified, gh.sent.free);
  assert.ok(counts.counted < most, `${counts.counted} counted calls`);
});
