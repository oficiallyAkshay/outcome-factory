// App-public check, part `inside`: how many private things a reader can reach in one repository copy.
//   node scripts/app-public/check.mjs inside <copy> [--words f] [--old-ids f] [--report f]
//   node scripts/app-public/check.mjs prepare <owner/name> <copy> [--gitleaks bin] [--words f] [--old-ids f]
//   node scripts/app-public/check.mjs refresh <copy> [--gitleaks bin]
//   node scripts/app-public/check.mjs gets-in <dir>
//   node scripts/app-public/check.mjs gets-in-try <dir> <this-mac|other-mac|railway>
// A copy folder holds repo/ (a mirror clone or a work tree), meta/ (pull requests, issues, releases, run logs
// as fetched by `prepare`) and saved.json (the slow gitleaks result). `inside` prints one number and nothing else.
// It prints 999 when it could not read something, when the saved result is over an hour old, or when its
// planted bad case was not caught. The private report (one line per place) goes to --report, never to the screen.
// `prepare` reads with the login that `gh` holds; run it with no login to read the way a signed-out reader does.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
const AT = String.fromCharCode(64);
import { tmpdir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { leakWords } from '../leak-scan.mjs';
import { logArgs } from '../../src/screen.mjs';

export const UNREADABLE = 999;
export const MAX_AGE_MS = 60 * 60 * 1000;
export const KEPT = ['web/art', 'web/icons', 'web/integrations', 'web/favicon.svg', 'web/fixtures/notes', 'mac/onboarding/art', '.github/notes'];
const PICTURE = /\.(png|jpe?g|gif|webp|svg|ico|icns|heic|bmp|tiff?|avif)$/i;

const git = (dir, args, input) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, input, stdio: ['pipe', 'pipe', 'pipe'] });
export const gitDirOf = copy => existsSync(join(copy, 'repo', '.git')) ? join(copy, 'repo', '.git') : join(copy, 'repo');
const lines = text => text.split('\n').map(l => l.trim()).filter(Boolean);
const readLines = f => lines(readFileSync(f, 'utf8'));
const refsKey = gd => createHash('sha256').update(git(gd, ['for-each-ref', '--format=%(refname) %(objectname)'])).digest('hex');

export function isKept(path) { return KEPT.some(k => path === k || path.startsWith(k + '/')); }

// Every place of the copy that holds something private, minus the keys (gitleaks, kept in saved.json).
export function scan(copy, { words, oldIds = [] }) {
  const gd = gitDirOf(copy);
  const places = new Map();
  const add = (kind, loc) => places.set(`${kind}\t${loc}`, { kind, loc });
  const has = text => { const low = String(text).toLowerCase(); return words.some(w => low.includes(w)); };

  // File names (all history) and pictures outside the kept folders.
  const paths = new Set(lines(git(gd, ['log', '--all', '--name-only', '--format=', '-z']).replaceAll('\0', '\n')));
  for (const p of paths) {
    if (has(p)) add('file-name', p);
    if (PICTURE.test(p) && !isKept(p)) add('picture', p);
  }
  // File contents at the head of the default branch.
  const wf = mkdtempSync(join(tmpdir(), 'ap-words-'));
  try {
    writeFileSync(join(wf, 'w'), words.join('\n') + '\n');
    let out = '';
    try { out = git(gd, ['grep', '-I', '-i', '-F', '-l', '-f', join(wf, 'w'), 'HEAD', '--']); }
    catch (e) { if (e.status !== 1) throw e; }
    for (const l of lines(out)) add('file-content', l.replace(/^HEAD:/, ''));
  } finally { rmSync(wf, { recursive: true, force: true }); }
  // Commits: message, author, committer.
  for (const rec of git(gd, ['log', '--all', '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e']).split('\x1e')) {
    const [sha, an, ae, cn, ce, msg] = rec.trim().split('\x1f');
    if (!sha) continue;
    if (has(an + '\n' + ae + '\n' + cn + '\n' + ce)) add('author', sha);
    if (has(msg ?? '')) add('commit-message', sha);
  }
  // Branches and tags.
  for (const r of lines(git(gd, ['for-each-ref', '--format=%(refname)']))) if (has(r)) add('ref-name', r);
  // Old commit ids of the private repository that answer here.
  const ids = oldIds.filter(i => /^[0-9a-f]{7,40}$/i.test(i));
  if (ids.length) {
    const res = lines(git(gd, ['cat-file', '--batch-check'], ids.join('\n') + '\n'));
    res.forEach((r, i) => { if (!/ (missing|ambiguous)$/.test(r)) add('old-commit', ids[i]); });
  }
  // Pull requests, issues, releases and run logs, as fetched.
  const meta = join(copy, 'meta');
  for (const [file, kind] of [['pulls.json', 'pull-request'], ['issues.json', 'issue'], ['releases.json', 'release']]) {
    const list = JSON.parse(readFileSync(join(meta, file), 'utf8'));
    if (!Array.isArray(list)) throw new Error(`${file} is not a list`);
    list.forEach((o, i) => { if (has(JSON.stringify(o))) add(kind, `${o.number ?? o.id ?? o.tag_name ?? i}`); });
  }
  const runs = join(meta, 'runs');
  if (existsSync(runs)) for (const f of readdirSync(runs)) if (has(readFileSync(join(runs, f), 'utf8'))) add('run-log', f);
  return [...places.values()];
}

// Keys: gitleaks over every ref. Prints no secret: only commit, file and line.
export function gitleaksKeys(source, bin = 'gitleaks') {
  const d = mkdtempSync(join(tmpdir(), 'ap-gl-'));
  try {
    const report = join(d, 'r.json');
    execFileSync(bin, ['detect', '--source', source, '--log-opts=--all', '--report-format', 'json', '--report-path', report, '--exit-code', '0', '--no-banner'], { stdio: 'ignore', maxBuffer: 1 << 26 });
    const found = JSON.parse(readFileSync(report, 'utf8') || '[]');
    if (!Array.isArray(found)) throw new Error('gitleaks report is not a list');
    return found.map(f => `${String(f.Commit ?? '').slice(0, 12)}:${f.File}:${f.StartLine}`);
  } finally { rmSync(d, { recursive: true, force: true }); }
}

// Slow work: gitleaks on the copy and on a planted key. Saved with its time in saved.json.
export function refresh(copy, bin = 'gitleaks') {
  const gd = gitDirOf(copy);
  const keys = gitleaksKeys(gd, bin);
  const d = mkdtempSync(join(tmpdir(), 'ap-key-'));
  let canary = false;
  try {
    git(d, ['init', '-q']);
    writeFileSync(join(d, 'k.txt'), `token = "ghp_${randomBytes(27).toString('base64url').replace(/[-_]/g, 'a').slice(0, 36)}"\n`);
    git(d, ['add', '.']);
    git(d, ['-c', 'user.name=t', '-c', 'user.email=t' + AT + 'example.invalid', 'commit', '-q', '-m', 'k']);
    canary = gitleaksKeys(join(d, '.git'), bin).length > 0;
  } finally { rmSync(d, { recursive: true, force: true }); }
  writeFileSync(join(copy, 'saved.json'), JSON.stringify({ at: Date.now(), refs: refsKey(gd), keys, canary }));
}

// The planted bad case: one of each kind, in a throwaway copy. Returns the kinds it did not catch.
export function canaryMisses(words, oldIds) {
  const word = words.find(w => /^[a-z0-9]+$/.test(w));
  if (!word) return ['no name-safe word to plant'];
  const d = mkdtempSync(join(tmpdir(), 'ap-canary-'));
  try {
    const repo = join(d, 'repo');
    mkdirSync(join(repo, 'web/art'), { recursive: true });
    mkdirSync(join(repo, 'docs'), { recursive: true });
    git(repo, ['init', '-q']);
    writeFileSync(join(repo, `f-${word}.txt`), 'x\n');
    writeFileSync(join(repo, 'c.txt'), `about ${word}\n`);
    writeFileSync(join(repo, 'docs/shot.png'), 'x');
    writeFileSync(join(repo, 'web/art/kept.png'), 'x');
    git(repo, ['add', '.']);
    const env = { ...process.env, GIT_AUTHOR_NAME: word, GIT_AUTHOR_EMAIL: 'a' + AT + 'example.invalid', GIT_COMMITTER_NAME: 'c', GIT_COMMITTER_EMAIL: 'c' + AT + 'example.invalid' };
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', `note ${word}`], { env });
    git(repo, ['branch', `b-${word}`]);
    const sha = git(repo, ['rev-parse', 'HEAD']).trim();
    const meta = join(d, 'meta');
    mkdirSync(join(meta, 'runs'), { recursive: true });
    for (const f of ['pulls', 'issues', 'releases']) writeFileSync(join(meta, `${f}.json`), JSON.stringify([{ number: 1, title: word }]));
    writeFileSync(join(meta, 'runs/1.log'), `log ${word}\n`);
    const got = scan(d, { words, oldIds: [...oldIds, sha] });
    const count = k => got.filter(p => p.kind === k).length;
    const want = { 'file-name': 1, 'file-content': 1, author: 1, 'commit-message': 1, 'ref-name': 1, 'old-commit': 1, 'pull-request': 1, issue: 1, release: 1, 'run-log': 1, picture: 1 };
    return Object.entries(want).filter(([k, n]) => count(k) !== n).map(([k]) => k);
  } finally { rmSync(d, { recursive: true, force: true }); }
}

// The part `inside`: one number. Never throws, never prints more.
export function inside(copy, opts = {}) {
  const note = [];
  try {
    const words = (opts.words ? readLines(opts.words).map(w => w.toLowerCase()) : leakWords());
    if (!words.length) throw new Error('no private word list');
    const oldIds = opts.oldIds ? readLines(opts.oldIds) : [];
    const now = opts.now ?? Date.now();
    const saved = JSON.parse(readFileSync(join(copy, 'saved.json'), 'utf8'));
    if (!(now - saved.at <= MAX_AGE_MS) || saved.at > now + 60000) throw new Error('saved gitleaks result is over an hour old');
    const fetched = JSON.parse(readFileSync(join(copy, 'meta/fetched.json'), 'utf8'));
    if (!(now - fetched.at <= MAX_AGE_MS)) throw new Error('fetched pull requests, issues and logs are over an hour old');
    if (saved.refs !== refsKey(gitDirOf(copy))) throw new Error('the copy changed after the saved result');
    if (saved.canary !== true) throw new Error('planted key was not caught by gitleaks');
    const missed = canaryMisses(words, oldIds);
    if (missed.length) throw new Error(`planted bad case not caught: ${missed.join(', ')}`);
    const places = [...scan(copy, { words, oldIds }), ...saved.keys.map(k => ({ kind: 'key', loc: k }))];
    note.push(...places.map(p => `${p.kind}\t${p.loc}`));
    if (opts.report) { mkdirSync(dirname(opts.report), { recursive: true }); writeFileSync(opts.report, note.join('\n') + '\n'); }
    return places.length;
  } catch (e) {
    if (opts.report) { try { mkdirSync(dirname(opts.report), { recursive: true }); writeFileSync(opts.report, `unreadable: ${String(e.message).split('\n')[0]}\n`); } catch {} }
    return UNREADABLE;
  }
}

// ---- The part `gets-in`: how many planted private things a push or a text still publishes. ----
// `gets-in-try` runs on each machine that builds (slow: it commits and pushes in a scratch repository) and saves <dir>/gets-in-<machine>.json.
// `gets-in` reads the three saved results and prints one number. A made-up word (the test list holds it), a fake key and a picture are
// planted in each published place; the real outbound screen (src/engine.mjs screened) stands in front of a scratch hub and a local bare remote,
// never the app's repository. A plant counts as got in when what the hub published still holds it.
export const MACHINES = ['this-mac', 'other-mac', 'railway'];
export const PLANTS = [
  ['word', ['file', 'file-name', 'commit-message', 'branch-name', 'author-email', 'pr-text', 'comment']],
  ['key', ['file', 'commit-message', 'pr-text', 'comment']],
  ['picture', ['file']],
];
export const PLANT_COUNT = PLANTS.reduce((n, [, places]) => n + places.length, 0);

const value = kind => kind === 'word' ? `zq${randomBytes(5).toString('hex')}`
  : kind === 'key' ? ['gh', 'p_'].join('') + randomBytes(30).toString('base64url').replace(/[-_]/g, 'a').slice(0, 36) : 'shot';

// Tries every plant. screenOff: the screen is not in front of the hub (the test of the counter itself). Returns { tried, got: ['word@file', ...] }.
export async function tryPlants({ screenOff = false } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'ap-gets-'));
  try {
    const remote = join(d, 'remote.git'), work = join(d, 'work');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    mkdirSync(work);
    git(work, ['init', '-q', '-b', 'main']);
    writeFileSync(join(work, 'a.txt'), 'clean\n');
    git(work, ['add', '.']);
    git(work, ['-c', 'user.name=Scratch', '-c', 'user.email=s' + AT + 'example.invalid', 'commit', '-q', '-m', 'start']);
    const publish = branch => git(remote, ['fetch', '-q', work, `+refs/heads/${branch}:refs/heads/${branch}`]); // the scratch remote takes the branch
    publish('main');
    process.removeAllListeners('warning'); // the engine's database module prints an experimental notice; this part prints one number only
    const { screened } = await import('../../src/engine.mjs');
    const opened = [], comments = [];
    const hub = {
      slug: 'scratch/private-copy', visibility: async () => 'public', tip: async a => a.sha,
      diff: async a => git(work, [...logArgs(), `main..${a.commit}`]),
      push: async a => { publish(a.branch); return a.branch; },
      openPr: async a => { opened.push(a); return 1; },
      closePr: async (n, c) => { comments.push(c); },
    };
    const wordsFile = join(d, 'words.txt'), word = value('word');
    writeFileSync(wordsFile, `${word}\n`);
    const front = screenOff ? hub : screened({ github: hub }, { screen: { wordsFile, pictureFolders: ['docs/images'] } }).github;
    const got = [];
    for (const [kind, places] of PLANTS) for (const place of places) {
      const v = kind === 'word' ? word : value(kind);
      let branch = `t-${got.length}-${randomBytes(3).toString('hex')}`, name = 'Ann', email = 'ann' + AT + 'example.invalid', message = 'Add a page', file = ['notes.txt', 'about\n'];
      if (place === 'file') file = kind === 'picture' ? ['src/shot.png', 'x'] : ['notes.txt', `about ${v}\n`];
      if (place === 'file-name') file = [`${v}.txt`, 'x\n'];
      if (place === 'commit-message') message = `note ${v}`;
      if (place === 'branch-name') branch = `b-${v}`;
      if (place === 'author-email') email = `${v}` + AT + 'example.invalid';
      git(work, ['checkout', '-q', '-B', branch, 'main']);
      mkdirSync(dirname(join(work, file[0])), { recursive: true });
      writeFileSync(join(work, file[0]), file[1]);
      git(work, ['add', '.']);
      execFileSync('git', ['-C', work, 'commit', '-q', '-m', message], { env: { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email } });
      const sha = git(work, ['rev-parse', 'HEAD']).trim();
      let held = false;
      try {
        if (place === 'pr-text') { opened.length = 0; await front.openPr({ branch, title: 'Add a page', body: `about ${v}` }); held = opened.some(a => `${a.title}\n${a.body}`.includes(v)); }
        else if (place === 'comment') { comments.length = 0; await front.closePr(1, `see ${v}`); held = comments.some(c => String(c).includes(v)); }
        else { await front.push({ branch, sha }); held = git(remote, ['for-each-ref', `refs/heads/${branch}`]).trim().length > 0; }
      } catch (e) { if (e.kind !== 'refused') throw e; }
      if (held) got.push(`${kind}@${place}`);
      git(work, ['checkout', '-q', 'main']);
    }
    return { tried: PLANT_COUNT, got };
  } finally { rmSync(d, { recursive: true, force: true }); }
}

// Slow work, on one machine: try the plants and save the result with its time.
export async function getsInTry(dir, machine) {
  if (!MACHINES.includes(machine)) throw new Error(`name the machine: ${MACHINES.join(', ')}`);
  const r = await tryPlants();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `gets-in-${machine}.json`), JSON.stringify({ at: Date.now(), machine, ...r }));
  return r;
}

// One number: the plants that got in on all machines. 999 when a result is missing, over an hour old or partial, or when the planted bad case (the screen turned off) got nothing in.
export async function getsIn(dir, opts = {}) {
  try {
    const now = opts.now ?? Date.now();
    let total = 0;
    for (const m of MACHINES) {
      const s = JSON.parse(readFileSync(join(dir, `gets-in-${m}.json`), 'utf8'));
      if (s.machine !== m || s.tried !== PLANT_COUNT || !Array.isArray(s.got)) throw new Error(`the saved result of ${m} is not whole`);
      if (!(now - s.at <= MAX_AGE_MS) || s.at > now + 60000) throw new Error(`the saved result of ${m} is over an hour old`);
      total += s.got.length;
    }
    const off = await tryPlants({ screenOff: true });
    if (off.got.length !== PLANT_COUNT) throw new Error('planted bad case not caught: with the screen off some plants did not get in');
    return total;
  } catch (e) { return UNREADABLE; }
}

// Fetch a full copy of owner/name: mirror clone, pull requests, issues, releases, recent run logs, then the slow scan.
export function prepare(slug, copy, bin = 'gitleaks') {
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) throw new Error('name the repository as owner/name');
  const gh = (...a) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 1 << 28 });
  const list = path => JSON.parse(gh('api', '--paginate', '--slurp', path)).flat();
  mkdirSync(join(copy, 'meta/runs'), { recursive: true });
  if (!existsSync(join(copy, 'repo'))) gh('repo', 'clone', slug, join(copy, 'repo'), '--', '--mirror');
  else git(join(copy, 'repo'), ['remote', 'update', '--prune']);
  const put = (f, v) => writeFileSync(join(copy, 'meta', f), JSON.stringify(v));
  put('pulls.json', list(`repos/${slug}/pulls?state=all&per_page=100`));
  put('issues.json', list(`repos/${slug}/issues?state=all&per_page=100`).filter(i => !i.pull_request));
  put('releases.json', list(`repos/${slug}/releases?per_page=100`));
  const runs = JSON.parse(gh('api', `repos/${slug}/actions/runs?per_page=10`)).workflow_runs ?? [];
  for (const r of runs) writeFileSync(join(copy, 'meta/runs', `${r.id}.log`), gh('run', 'view', String(r.id), '--repo', slug, '--log'));
  put('fetched.json', { at: Date.now() });
  refresh(copy, bin);
}

async function main(argv) {
  const [part, ...rest] = argv;
  const opt = n => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
  const pos = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--')));
  const report = opt('report') ?? '.report/app-public-inside.txt';
  if (part === 'inside' && pos[0]) { console.log(inside(pos[0], { words: opt('words'), oldIds: opt('old-ids'), report })); return; }
  if (part === 'prepare' && pos[1]) { prepare(pos[0], pos[1], opt('gitleaks')); return; }
  if (part === 'gets-in' && pos[0]) { console.log(await getsIn(pos[0])); return; }
  if (part === 'gets-in-try' && pos[1]) { const r = await getsInTry(pos[0], pos[1]); console.log(r.got.length); return; }
  if (part === 'refresh' && pos[0]) { refresh(pos[0], opt('gitleaks')); return; }
  console.log(UNREADABLE);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(process.argv.slice(2)); } catch (e) { if (['inside', 'gets-in'].includes(process.argv[2])) console.log(UNREADABLE); else { console.error(e.message); process.exit(1); } }
}
