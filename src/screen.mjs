// The outbound screen (rule 5): before the engine pushes or writes anything public, it reads what would leave.
// A pure module: text and paths in, stops out. A diff stops on a protected path (a rename, a mode change, a binary
// or a symlink counts, by its old and new path), an added credential, or a private word;
// removed lines never stop (owner, 2026-12-13: a deletion is the agent's work, not a leak);
// a new web address alone never stops (owner, 2026-12-12: a deny list, not an allow list): a private address goes in the
// private word list; a public text stops on a private word. A stop is approved once for its exact
// lines (a hash), so a new diff needs a new approval. When unsure (an unreadable word list, a diff that cannot be
// read, a word list that is missing, empty or stale) it refuses. A word list that is not set at all is the owner's choice of none, and the other rules run.
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';

// The screen (an added line stops the push, a question never quotes one) and the leak scan (a tracked file fails the check) read this one list.
export const KEY_SHAPES = [
  /\b(sk|ghp|gho|lin_api|xox[bp])[_-][A-Za-z0-9]{16,}/,
  /\bsk-(?:ant|proj)-[A-Za-z0-9_-]{20,}/, // Anthropic, OpenAI project keys
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/, // Stripe secret and restricted keys
  /\bgithub_pat_[A-Za-z0-9_]{22,}/, /\bgh[pousr]_[A-Za-z0-9]{30,}/, // GitHub fine-grained and classic tokens
  /\bnpm_[A-Za-z0-9]{30,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/, // Slack
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{35}/, // Google API key
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

// Both screens read this one git log. The agent writes this repository's refs and config, so nothing it can set may change the read: no replace refs or grafts, fixed prefixes and encoding.
// Each commit opens with its id, then its author and committer lines, then its message, so a stop names the commit and field it hit.
export const logArgs = () => ['--no-replace-objects', '-c', 'core.quotePath=false', 'log', '-p', '--root', '--cc', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--src-prefix=a/', '--dst-prefix=b/', '--encoding=UTF-8', '--format=%x00%H%n%an <%ae>%n%cn <%ce>%n%B%n%x00%x00'];

// One regular expression a line, from a file kept outside the repository (screen.wordsFile). The screen fails closed: a list
// that is set but missing, unreadable, empty (no pattern line) or stale throws, so the screen refuses. Stale: the list was
// last changed before one of the files or folders it is made from (screen.wordsSources) was, by modification time.
export function privateWords({ wordsFile: file, wordsSources: sources = [] } = {}) {
  if (!file) return [];
  let text, at;
  try { text = readFileSync(file, 'utf8'); at = statSync(file).mtimeMs; }
  catch (e) { throw refusal(`the private word list cannot be read: ${e.code === 'ENOENT' ? `it is missing (${file})` : e.message}`); }
  const words = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  if (!words.length) throw refusal(`the private word list is empty: ${file} holds no pattern`);
  for (const source of sources) {
    let changed;
    try { changed = statSync(source).mtimeMs; } catch (e) { throw refusal(`a source of the private word list cannot be read: ${e.message}`); }
    if (changed > at) throw refusal(`the private word list is stale: it is older than its source ${source}; make the list again`);
  }
  return words.map(l => new RegExp(l, 'i'));
}

export const refusal = reason => Object.assign(new Error(`outbound screen refused: ${reason}`), { kind: 'refused' });
// Not path.matchesGlob: it does not match a dotfile with *, so a protected `*` would let .env through.
const GLOB_PART = { '?': '[^/]', '*': '[^/]*', '**/': '(.*/)?' };
const glob = g => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?|\*|\?/g, m => GLOB_PART[m] ?? '.*')}$`);

// lines: { path, sign, text } for each added (+) or removed (-) line. paths: every file the diff names, by its old and
// new path (a rename, a mode change, a binary and a symlink show no + or - line, so the lines alone never see them).
const unquote = p => (p.startsWith('"') ? p.replace(/^"|"$/g, '').replace(/\\(["\\])/g, '$1') : p);
function changes(diff) {
  const lines = [], paths = new Set(), added = new Set(); // added: the paths a diff creates (a new file, a copy or a rename's new path)
  let now = null; // the path the current diff header names
  let from = null, path = null, msg = 0, hunk = false; // hunk: inside a patch's lines, where "+++ " is an added line, not a file header
  let commit = null; // the commit a line belongs to (logArgs puts its id first)
  const push = l => lines.push(commit ? { ...l, commit } : l);
  for (let line of String(diff).split('\n')) {
    // A log commit is \0, its id, author, committer and message, then \0\0: a message holds no NUL and a diff line never starts with one.
    if (line.startsWith('\0\0')) { msg = 0; continue; }
    if (line.startsWith('\0')) {
      path = null; hunk = false; msg = 1; line = line.slice(1);
      // Both readers (logArgs, here and in adapters/github.mjs) put the id first: text without it is not read as clean.
      if (!/^[0-9a-f]{40,64}$/.test(line)) throw refusal('the diff names a commit without its id');
      commit = line; continue;
    }
    if (msg) { push({ path: msg === 1 ? '(commit author)' : msg === 2 ? '(commit committer)' : '(commit message)', sign: 'm', text: line }); if (msg < 3) msg++; continue; }
    if (line.startsWith('diff ')) hunk = false;
    else if (line.startsWith('@@')) { hunk = true; continue; }
    const cc = /^diff --cc (.+)$/.exec(line);
    if (cc) { path = null; paths.add(unquote(cc[1])); continue; }
    const head = /^diff --git (.+)$/.exec(line);
    if (head) {
      path = null; now = /^"?a\/.*? "?b\/(.*?)"?$/.exec(head[1])?.[1] ?? null;
      const w = head[1], k = (w.length - 5) / 2;
      if (w.startsWith('a/') && Number.isInteger(k) && w.slice(2, 2 + k) === w.slice(w.length - k)) now = w.slice(2, 2 + k);
      // "a/P b/P": the two halves are the same path; a renamed file also has its rename lines.
      const h = head[1], n = (h.length - 5) / 2;
      if (h.startsWith('a/') && Number.isInteger(n) && h.slice(2, 2 + n) === h.slice(h.length - n)) paths.add(unquote(h.slice(2, 2 + n)));
      else for (const m of /^"?a\/(.*?)"? "?b\/(.*?)"?$/.exec(h)?.slice(1) ?? [h]) paths.add(m);
      continue;
    }
    const move = /^(rename|copy) (from|to) (.+)$/.exec(line);
    if (move) { paths.add(unquote(move[3])); if (move[2] === 'to') added.add(unquote(move[3])); continue; }
    if (!hunk && line.startsWith('new file mode') && now) { added.add(unquote(now)); continue; }
    if (!hunk && line.startsWith('--- ')) { from = unquote(line.slice(4)).replace(/^a\//, ''); continue; }
    if (!hunk && line.startsWith('+++ ')) { const to = unquote(line.slice(4)).replace(/^b\//, ''); path = to === '/dev/null' ? from : to; if (path) paths.add(path); continue; }
    if (path && /^[+-]/.test(line)) push({ path, sign: line[0], text: line.slice(1) });
  }
  // gone: a line a commit adds and a later commit of the same log removes (the same path and text), so the last state of the branch does not hold it.
  const open = new Map();
  for (const l of lines) {
    if (!l.commit || (l.sign !== '+' && l.sign !== '-')) continue;
    const k = `${l.path}\0${l.text}`;
    if (l.sign === '+') open.set(k, [...(open.get(k) ?? []), l]);
    else { const from = (open.get(k) ?? []).find(x => x.commit !== l.commit); if (from) { from.gone = true; l.gone = true; open.set(k, open.get(k).filter(x => x !== from)); } }
  }
  return { lines, paths: [...paths], added: [...added] };
}

// A new picture or video is refused by folder, never read (a picture can hold what no word list sees). pictureFolders is a setting of the
// repository: screen.pictureFolders is a list of folders, or an object of such lists by repository (owner/name), with * for the rest.
// Not set: no folder rule. An empty list: no folder is allowed.
export const MEDIA = /\.(png|jpe?g|gif|webp|bmp|tiff?|ico|heic|heif|avif|svg|mp4|m4v|mov|webm|mkv|avi|mpe?g|wmv|flv)$/i;
export const pictureFolders = (screen = {}, slug) => { const f = screen.pictureFolders; return Array.isArray(f) ? f : f && typeof f === 'object' ? f[slug] ?? f['*'] : undefined; };

// Returns [{ rule, lines }].
// held: a test for a value the engine read as a secret (src/secrets.mjs); an added line or a commit message that holds one stops (secret-value).
export async function screenDiff(diff, { protected: protect = [], words = [], held = () => false, pictures } = {}) {
  const { lines, paths, added } = changes(diff), stops = [];
  const add = (rule, hit) => hit.length && stops.push({ rule, lines: hit });
  const globs = protect.map(glob), guarded = p => globs.some(g => g.test(p));
  // A protected path stops whatever changed in it; a file with no changed line (a rename, a mode change, a binary) is named by its path.
  add('protected', [...lines.filter(l => guarded(l.path)), ...paths.filter(p => guarded(p) && !lines.some(l => l.path === p)).map(p => ({ path: p, sign: '', text: '(changed)' }))]);
  add('secret', lines.filter(l => (l.sign === '+' || l.sign === 'm') && KEY_SHAPES.some(p => p.test(l.text))));
  add('secret-value', lines.filter(l => l.sign !== '-' && held(l.text)));
  const hit = s => words.some(w => w.test(s));
  add('private-words', [...lines.filter(l => l.sign !== '-' && hit(l.text)).map(l => ({ ...l, found: found(words, l.text) })), ...paths.filter(hit).map(p => ({ path: p, sign: 'path', text: p, found: found(words, p) }))]);
  if (Array.isArray(pictures)) {
    const ok = pictures.map(f => glob(`${String(f).replace(/^\.?\/+|\/+$/g, '')}/**`));
    add('pictures', added.filter(p => MEDIA.test(p) && !ok.some(g => g.test(p))).map(p => ({ path: p, sign: 'picture', text: p })));
  }
  // whole: the stopped lines are every changed line and path of the diff (commit messages aside), so taking them out leaves no change.
  const id = l => `${l.path}\0${l.sign}\0${l.text}`, stopped = new Set(stops.flatMap(s => s.lines.map(id))), named = new Set(stops.flatMap(s => s.lines.map(l => l.path)));
  if (stops.length && lines.every(l => l.sign === 'm' || stopped.has(id(l))) && paths.every(p => named.has(p))) for (const s of stops) s.whole = true;
  return stops;
}

// A diff too long to read as one string, cut into pieces at line boundaries so each piece can be screened as a diff of its own. A piece
// that starts inside a commit or a file repeats the commit's id and the file's header (with a stand-in for the commit's message), so
// the screen still knows which commit and which path each line belongs to. write(text) takes the output as it arrives, end() the rest.
// A commit message is never cut. Every changed line of the input is in exactly one piece.
export function diffSplitter(limit, emit) {
  let buf = '', rest = '', id = null, file = [], msg = false, hunk = false;
  const head = () => `${id ? `\0${id}\n-\n-\n-\n\0\0\n` : ''}${file.join('\n')}${file.length ? '\n' : ''}${hunk ? '@@ -0,0 +0,0 @@\n' : ''}`;
  const take = line => {
    if (line.startsWith('\0\0')) msg = false;
    else if (line.startsWith('\0')) { id = line.slice(1); file = []; hunk = false; msg = true; }
    else if (!msg) {
      if (line.startsWith('diff ')) { file = [line]; hunk = false; }
      else if (line.startsWith('@@')) hunk = true;
      else if (!hunk && file.length && /^(--- |\+\+\+ )/.test(line)) file.push(line);
    }
    buf += `${line}\n`;
    if (buf.length >= limit && !msg) { emit(buf); buf = head(); }
  };
  return {
    write(text) { const parts = (rest + text).split('\n'); rest = parts.pop(); for (const l of parts) take(l); },
    end() { if (rest) { buf += rest; rest = ''; } if (buf.trim()) emit(buf); buf = ''; },
  };
}

// texts: { name: text }; one private-words stop names the texts that hit.
export function screenText(texts, words = []) {
  const hit = Object.entries(texts).filter(([, t]) => t && (words.some(w => w.test(String(t))) || KEY_SHAPES.some(p => p.test(String(t))))).map(([name, t]) => ({ path: name, sign: 'text', text: KEY_SHAPES.some(p => p.test(String(t))) ? '(text that looks like a credential)' : String(t), found: found(words, String(t)) }));
  return hit.length ? [{ rule: 'private-words', lines: hit }] : [];
}

// The lines of a refused agent push (src/agent-push.mjs): for each hit, the commit, the field (message, author, committer, file or
// branch name) and the word it hit, then how to clear it. A push sends every commit of the branch, so a new commit on top never
// clears a hit: one in the newest commit clears by amending it, one in an earlier commit only by a squash.
// tip: the commit pushed (none: the lines say only that the commit that added the hit must change); upstream: the base the branch starts from, such as origin/main.
const FIELD = { '(commit message)': 'message', '(commit author)': 'author', '(commit committer)': 'committer', branch: 'branch name' };
export function refusalLines(stops = [], { tip, upstream } = {}) {
  const short = c => c.slice(0, 7), out = [], seen = new Set(), earlier = new Set();
  let newest = false, unknown = false; // unknown: no tip given, so which commit is the newest is not known
  for (const s of stops) for (const l of s.lines.slice(0, 20)) {
    const field = FIELD[l.path] ?? (l.sign === 'path' ? `file name ${l.path}` : l.sign === 'picture' ? `file ${l.path}` : `file ${l.path}${l.sign === '-' ? ' (removed line)' : l.sign === '+' ? ' (added line)' : ''}`);
    const what = l.sign === 'picture' ? 'a new picture or video outside the folders this repository allows (screen.pictureFolders)' : l.found?.length ? l.found.map(w => `"${w}"`).join(', ')
      : KEY_SHAPES.some(p => p.test(l.text)) ? 'a line that looks like a credential' : `${l.sign === 'm' ? '' : l.sign}${String(l.text).slice(0, 120)}`;
    const line = `  ${s.rule}: ${l.commit ? `commit ${short(l.commit)} ` : ''}${field}: ${what}`;
    if (seen.has(line)) continue;
    seen.add(line); out.push(line);
    if (l.commit && !tip) unknown = true; else if (l.commit && l.commit !== tip) earlier.add(short(l.commit)); else if (l.commit) newest = true;
  }
  if (unknown) out.push('A push sends every commit of the branch, so a new commit on top cannot clear it: change the commit that added it (amend it, or squash the branch into one clean commit).');
  else if (earlier.size) out.push(`The hit is in an earlier commit (${[...earlier].join(', ')}). A push sends every commit of the branch, so a new commit cannot clear it: squash the branch into one clean commit (git reset --soft ${upstream ?? '<base>'} && git commit), then push again with --force-with-lease.`);
  else if (newest) out.push('The hit is in the newest commit. A new commit on top cannot clear it: fix it and amend that commit (git commit --amend, with --reset-author for an author), then push again.');
  return out;
}

// The commits of a stop whose only hits are a private word in a commit's author or committer: { <commit id>: Set of 'author' and
// 'committer' }. Null when anything else stops too (a message, a file, the branch name, another rule): then the change itself must
// change, which is the build's work. The engine clears these alone, with every file as it is (src/engine.mjs screened, push).
export function identityHits(stops = []) {
  const lines = stops.flatMap(s => s.lines.map(l => ({ ...l, rule: s.rule })));
  if (!lines.length || !lines.every(l => l.rule === 'private-words' && l.commit && ['(commit author)', '(commit committer)'].includes(l.path))) return null;
  const out = {};
  for (const l of lines) (out[l.commit] ??= new Set()).add(FIELD[l.path]);
  return out;
}
// Is a hit in a commit the branch already holds? A push sends every commit, so only a rewrite of the branch (an amend, a squash)
// clears it, and that needs a force push: the build that does it runs on the engine machine (src/runner.mjs redo, rewrites).
export const inCommit = (stops = []) => stops.some(s => s.lines.some(l => l.commit));

// The words of the list that a text holds, as written in the text (the owner wants the question to name them, 2026-12-09).
export const found = (words, s) => [...new Set(words.flatMap(w => { const g = new RegExp(w.source, w.flags.includes('g') ? w.flags : `${w.flags}g`); return [...String(s).matchAll(g)].map(m => m[0]); }))].slice(0, 5);

// A public text with a private name is written again with a generic phrase, so no one has to approve it. Pure: text and words in, text out.
export const GENERIC = 'a private repository';
export const generalize = (text, words = []) => words.reduce((t, w) => t.replace(new RegExp(w.source, w.flags.includes('g') ? w.flags : `${w.flags}g`), GENERIC), String(text ?? ''));

export const approvalKey = stops => createHash('sha256').update(JSON.stringify(stops.map(s => [s.rule, s.lines.map(l => (l.pushed ? [l.path, l.sign, l.text, 'pushed'] : [l.path, l.sign, l.text]))]))).digest('hex');

// A stop that only the protected-path rule raised: the one stop of an agent's push that the owner may let through (src/questions.mjs).
export const protectedOnly = stops => stops?.length > 0 && stops.every(s => s.rule === 'protected');

export function screenState(screen = {}) {
  let words;
  try { words = screen.wordsFile ? `${privateWords(screen).length} private word patterns` : 'no private word list set, so private words are not screened'; }
  catch (e) { return { ok: false, detail: e.message }; }
  return { ok: true, detail: `${words}; ${screen.protected?.length ?? 0} protected paths` };
}

// Run before a repository goes public. With no word list it refuses: an empty answer would mean clean.
export async function screenHistory(repo, words, run) {
  if (!words.length) throw refusal('no private word list is set (screen.wordsFile)');
  const log = String(await run('git', ['-C', repo, ...logArgs(), '--all'], { whole: true }));
  const hit = s => words.some(w => w.test(s));
  const out = [];
  // A commit starts after a newline only: a multiline ^ also matches after a carriage return, which a binary or CRLF file holds.
  for (const chunk of `\n${log}`.split(/\n\0(?!\0)/).slice(1)) {
    const commit = chunk.slice(0, chunk.indexOf('\n'));
    const { lines, paths } = changes(`\0${chunk}`);
    const said = f => lines.some(l => l.sign === 'm' && f(l.path) && hit(l.text));
    const where = [said(p => p === '(commit message)') && 'message', said(p => p !== '(commit message)') && 'author', lines.some(l => l.sign === '+' && hit(l.text)) && 'added lines',
      paths.some(hit) && 'file names'].filter(Boolean);
    if (where.length) out.push({ commit, where });
  }
  return out;
}
