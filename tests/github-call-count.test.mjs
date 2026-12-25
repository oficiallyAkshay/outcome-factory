// One busy hour of GitHub calls, counted: 10 repositories, 45 pull requests that wait, 50 merges. The real kernel, adapter,
// controller and merge steps run on a stand-in GitHub that answers as GitHub does: each answer has an ETag of that token and that
// body, a "not modified" answer costs nothing, every answer says what is left of the token's hour, and the repository inside an
// answer changes with every push. There is no checkout to read, so every look goes to GitHub: the dearest case. git is a stand-in too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { github, lender } from '../adapters/github.mjs';
import { createKernel, CALLS_KEY } from '../src/github-kernel.mjs';
import { writeLimiter } from '../src/pr-limit.mjs';
import { watchRequired } from '../src/main-red.mjs';

const START = Date.UTC(2026, 11, 24, 12), MIN = 60_000, STEP = 10_000, LIMIT = 5000;
const REPOS = 10, AT_START = 45, ALL = 50;
let t = START;
const iso = at => new Date(at).toISOString();
const hash = text => createHash('sha1').update(text).digest('hex');

// ----- the stand-in: commits, pull requests and one CI run for each pushed commit -----
function standIn() {
  let ids = 1000, made = 0;
  const commits = new Map(), repos = [], unknown = [], sent = { all: 0, free: 0 }, left = new Map();
  const commit = (parents, message, files, ci) => {
    const sha = hash(`commit ${made++}`), id = ids++;
    commits.set(sha, { sha, parents, message, files, at: t, run: ci ? { id, from: t, takes: ci } : null });
    return sha;
  };
  const ancestor = (a, b) => { const seen = [b]; for (let i = 0; i < seen.length; i++) { if (seen[i] === a) return true; for (const p of commits.get(seen[i]).parents) if (!seen.includes(p)) seen.push(p); } return false; };
  const ciTime = n => (3 + (n * 7) % 6) * MIN;
  for (let i = 0; i < REPOS; i++) repos.push({ slug: `o/r${i}`, strict: i % 2 === 0, main: commit([], 'first', [], 1), pulls: new Map(), branches: new Set(), pushed: t, next: 1, merges: 0 });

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
    r.pulls.set(number, { number, branch, head, local: head, title: `Change ${ticket}`, files: [`src/${ticket}.mjs`], open: true, merged: false, sha: null, auto: null, updated: t, computedFor: null, computedAt: 0 });
    r.branches.add(branch); r.pushed = t;
    return number;
  }

  // ----- the answers -----
  const repoBody = r => ({ full_name: r.slug, private: false, fork: false, archived: false, default_branch: 'main', pushed_at: iso(r.pushed), updated_at: iso(r.pushed), open_issues_count: [...r.pulls.values()].filter(p => p.open).length, allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false });
  const pullBody = (r, p) => ({
    number: p.number, html_url: `https://github.com/${r.slug}/pull/${p.number}`, state: p.open ? 'open' : 'closed', title: p.title, updated_at: iso(p.updated), auto_merge: p.auto, merge_commit_sha: p.sha,
    head: { ref: p.branch, sha: p.head, repo: repoBody(r) }, base: { ref: 'main', sha: commits.get(p.head).parents.at(-1), repo: repoBody(r) },
  });
  // GitHub works out whether a pull request merges after it is first asked, again after each move of main.
  function onePull(r, p) {
    if (p.computedFor !== r.main) Object.assign(p, { computedFor: r.main, computedAt: t + 2000 });
    const known = p.open && t >= p.computedAt;
    return { ...pullBody(r, p), merged: p.merged, changed_files: p.files.length, mergeable: known ? true : null,
      mergeable_state: !known ? 'unknown' : r.strict && behind(r, p) ? 'behind' : passed(p.head) ? 'clean' : 'blocked' };
  }
  const runBody = (r, c) => ({ id: c.run.id, name: 'ci', path: '.github/workflows/ci.yml', head_sha: c.sha, ...runState(c.run), created_at: iso(c.at), html_url: `https://github.com/${r.slug}/actions/runs/${c.run.id}` });
  const checkBody = (r, c) => ({ id: c.run.id * 10, name: 'test', ...runState(c.run), started_at: iso(c.at), details_url: `https://github.com/${r.slug}/actions/runs/${c.run.id}/job/${c.run.id * 10}`, app: { slug: 'github-actions' } });
  const reachable = r => {
    const list = [r.main, ...[...r.pulls.values()].flatMap(p => { const out = []; for (let at = p.head; at && commits.get(at).message !== 'first'; at = commits.get(at).parents[0]) { out.push(at); if (!commits.get(at).parents.length) break; } return out; })];
    for (let at = r.main; commits.get(at).parents.length; at = commits.get(at).parents[0]) list.push(commits.get(at).parents[0]);
    return [...new Set(list)].map(s => commits.get(s)).filter(c => c.run).sort((a, b) => b.run.id - a.run.id);
  };
  const shaOf = (r, ref) => (ref === 'main' ? r.main : commits.has(ref) ? ref : [...r.pulls.values()].find(p => p.branch === ref)?.head);
  const history = (r, ref, n) => { const out = []; for (let at = shaOf(r, ref); at && out.length < n; at = commits.get(at).parents[0]) out.push({ sha: at, commit: { message: commits.get(at).message } }); return out; };
  function compare(r, a, b) {
    const from = shaOf(r, a), to = shaOf(r, b), added = [];
    for (let at = to; at && !ancestor(at, from); at = commits.get(at).parents[0]) added.push(commits.get(at));
    const status = from === to ? 'identical' : ancestor(from, to) ? 'ahead' : ancestor(to, from) ? 'behind' : 'diverged';
    return { status, files: [...new Set(added.flatMap(c => c.files))].map(filename => ({ filename })), commits: added.reverse().map(c => ({ sha: c.sha, commit: { message: c.message } })) };
  }

  // [status, body] of one REST request.
  function route(method, url) {
    const [path, query = ''] = url.split('?'), q = new URLSearchParams(query);
    const m = /^repos\/(o\/r\d+)(?:\/(.*))?$/.exec(path), r = m && repos.find(x => x.slug === m[1]), rest = m?.[2] ?? '';
    const none = [404, { message: 'Not Found' }];
    if (!r) return null;
    let x;
    if (!rest) return [200, repoBody(r)];
    if (rest === 'rules/branches/main') return [200, [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: r.strict, required_status_checks: [{ context: 'test' }] } }]];
    if (rest === 'pulls') {
      const all = [...r.pulls.values()].sort((a, b) => b.number - a.number);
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
      const sha = q.get('head_sha'), list = reachable(r).filter(c => !sha || c.sha === sha).slice(0, 100);
      return [200, { total_count: list.length, workflow_runs: list.map(c => runBody(r, c)) }];
    }
    if (/^actions\/runs\/\d+\/timing$/.test(rest)) return [200, { run_duration_ms: 3 * MIN, billable: { UBUNTU: { total_ms: 3 * MIN } } }];
    if ((x = /^git\/ref\/heads\/(.+)$/.exec(rest))) return r.branches.has(x[1]) ? [200, { ref: `refs/heads/${x[1]}` }] : none;
    if ((x = /^git\/refs\/heads\/(.+)$/.exec(rest)) && method === 'DELETE') { r.branches.delete(x[1]); r.pushed = t; return [204, null]; }
    if (rest === 'issues' || rest === 'issues/comments' || rest === 'releases') return [200, []];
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
    const answer = route(method, url);
    if (!answer) unknown.push(`${method} ${url}`);
    const [status, data] = answer ?? [404, { message: 'Not Found' }];
    const body = data === null ? '' : JSON.stringify(data), tag = `W/"${hash(`${token}\n${body}`)}"`;
    const free = method === 'GET' && status === 200 && etag === tag;
    sent.all++;
    if (free) sent.free++;
    const b = free ? left.get(token) ?? { remaining: LIMIT } : spend(token);
    const code = free ? 304 : status;
    const head = [`HTTP/2.0 ${code} X`, `Etag: ${tag}`, `X-Ratelimit-Remaining: ${b.remaining}`, `X-Ratelimit-Reset: ${(START + 60 * MIN) / 1000}`, 'X-Ratelimit-Resource: core'];
    const out = include ? [...head, '', free ? '' : body].join('\n') : body;
    if (code >= 300) throw Object.assign(new Error(`gh exited 1: gh: HTTP ${code}`), { out, err: `gh: HTTP ${code}` });
    return out;
  }
  // gh and the token pool, as the kernel and its lenders run them. A lent token lasts an hour from when it is lent.
  const run = async (cmd, args, opts = {}) => {
    if (cmd === 'gh') return gh(args, opts.env?.GH_TOKEN ?? 'login');
    if (args[0] === 'report') return '';
    const token = `${args[1]}-${Math.floor((t - START) / (55 * MIN))}`;
    return JSON.stringify({ secret: token, lease: token, lease_ends_at: iso(t + 60 * MIN) });
  };

  // ----- git in a checkout: only what a merge reads about the engine's own branch -----
  const git = r => async (cmd, args) => {
    const [a, b, c, d] = args, of = ref => (ref.startsWith('refs/remotes/') ? r.main : ref);
    if (a === 'rev-parse' && b === '--is-shallow-repository') return 'true\n';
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
  return { repos, run, git, openPull, advance, unknown, sent };
}

test('a busy hour of 45 waiting pull requests and 50 merges counts under 2,000 GitHub calls', { timeout: 300_000 }, async t_ => {
  const clock = Date.now;
  Date.now = () => t;
  t_.after(() => { Date.now = clock; });
  const gh = standIn();
  const db = open(':memory:', { now: () => t });
  const lend = lender({ lend: ['pool', 'lend', 'read'], report: ['pool', 'report'], run: gh.run, now: () => t });
  const lendMerge = lender({ lend: ['pool', 'lend', 'merge'], run: gh.run, now: () => t });
  const kernel = createKernel({ run: gh.run, lend, lendMerge, db, now: () => t, log: () => {} });
  // As the engine makes them (src/engine.mjs): a new adapter for each look at a ticket.
  const hubOf = r => github({ repo: r.slug, cwd: `/x/${r.slug}`, run: gh.git(r), kernel, mergeToken: lendMerge, limiter: writeLimiter(db) });
  const repoOf = name => gh.repos[Number(name.slice(1))];
  const hubs = gh.repos.map(hubOf);
  const adapters = { github: hubs[0], githubs: hubs, githubFor: ticket => hubOf(repoOf(ticket.repo)) };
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
  const file = n => db.upsertTicket({ id: `A-${n}`, source: 'test', job: 'ship', outcome: `A-${n}`, intent: 'open', repo: `r${(n - 1) % REPOS}` });
  const turn = async () => { await c.tick(); await c.settle(); };

  let filed = 0;
  while (filed < AT_START) file(++filed);
  let waited = 0;
  for (let step = 1; step <= (60 * MIN) / STEP - 1; step++) {
    t = START + step * STEP;
    if (filed < ALL && step % 24 === 0) file(++filed); // a new one every 4 minutes
    gh.advance();
    if (step % 6 === 0) await watchRequired(db, hubs);
    await turn();
    if (step === 1) waited = db.runsIn('waiting').length;
  }

  const counts = kernel.counts();
  kernel.close();
  const by = JSON.parse(db.kv(`${CALLS_KEY}${counts.hour}`));
  const rows = Object.entries(by).sort((a, b) => (b[1].calls - b[1].notModified) - (a[1].calls - a[1].notModified) || a[0].localeCompare(b[0]));
  const width = Math.max(...rows.map(([k]) => k.length));
  const line = (name, calls, free) => `${name.padEnd(width)}  ${String(calls).padStart(6)}  ${String(free).padStart(12)}  ${String(calls - free).padStart(7)}`;
  console.log([`${'action|sign-in'.padEnd(width)}   calls  not modified  counted`, ...rows.map(([k, v]) => line(k, v.calls, v.notModified)), line('total', counts.total, counts.notModified)].join('\n'));

  const pulls = gh.repos.flatMap(r => [...r.pulls.values()]);
  assert.deepEqual(gh.unknown, [], 'the stand-in answered every request');
  assert.equal(waited, AT_START, `${AT_START} pull requests wait`);
  assert.deepEqual(pulls.filter(p => p.open).map(p => p.title), [], 'every armed green pull request merged');
  assert.equal(gh.repos.reduce((n, r) => n + r.merges, 0), ALL);
  assert.equal(db.tickets().filter(x => x.stage === 'done').length, ALL, 'and every run saw its merge');
  assert.equal(counts.total, gh.sent.all, 'the kernel counts every request GitHub got');
  assert.equal(counts.notModified, gh.sent.free);
  assert.ok(counts.counted < 2000, `${counts.counted} counted calls`);
});
