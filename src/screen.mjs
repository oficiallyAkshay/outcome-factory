// The outbound screen (rule 5): before the engine pushes or writes anything public, it reads what would leave.
// A pure module: text and paths in, stops out; it imports nothing of the engine (src/engine.mjs wraps each outbound
// adapter method with it once). A diff stops on a changed path that is protected (a rename, a mode change, a binary
// or a symlink counts, by its old and new path), too many removed lines, a host the base never named, an added
// credential (a token or private key header), or a private word; a public text (branch name, pull request title and body, ticket text, comment, release notes) stops on a
// private word. A stop is approved once for its exact lines (a hash), so a new diff needs a new approval. When
// unsure (an unreadable word list, a diff that cannot be read) it refuses. A word list that is not set at all is
// the owner's choice of none: screenState says so, and the other rules run.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// What a credential looks like: a service token (sk, ghp, gho, lin_api, xox) or a private key header.
// The screen (an added line stops the push, a question never quotes one) and the leak scan (a tracked file fails the check) read this one list.
export const KEY_SHAPES = [/\b(sk|ghp|gho|lin_api|xox[bp])[_-][A-Za-z0-9]{16,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];

// The git log both screens read, so they cannot read different things: each commit with its author, committer and
// message, then its patch. lead: text before the author line (the history screen names the commit there).
export const logArgs = (lead = '') => ['-c', 'core.quotePath=false', 'log', '-p', '--cc', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', `--format=%x00${lead}%an <%ae>%n%cn <%ce>%n%B%n%x00%x00`];

const MAX_DELETIONS = 150; // net removed lines a change may carry without an approval

// The private words: one regular expression a line (a line starting # is a comment), from a file kept outside the
// repository. A file that is set but unreadable throws, so the screen refuses.
export function privateWords(file) {
  if (!file) return [];
  try {
    return readFileSync(file, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => new RegExp(l, 'i'));
  } catch (e) { throw refusal(`the private word list cannot be read: ${e.message}`); }
}

export const refusal = reason => Object.assign(new Error(`outbound screen refused: ${reason}`), { kind: 'refused' });
const glob = g => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?|\*|\?/g, m => ({ '?': '[^/]', '*': '[^/]*', '**/': '(.*/)?' })[m] ?? '.*')}$`);
// A host: after a scheme (or a bare //) and a login, or in the scp form user@host:path; a name, an IPv4 address or a
// bracketed IPv6 one. The login stops at ? # and a backslash, where a browser starts the path: the host is the one before them.
const HOST = /(?:(?:\b(?:https?|wss?|ftp|sftp|ssh|git):\/\/|(?<![\w:/.])\/\/)(?:[^/\s@?#\\]*@)?|\b[\w.-]+@(?=[^\s@]+:))([\p{L}\p{N}.-]+\.\p{L}{2,}|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\])/giu;
const hostsOf = text => [...text.matchAll(HOST)].map(m => m[1].toLowerCase());

// What a unified diff changes: { lines, paths }. lines: { path, sign, text } for each added (+) or removed (-) line.
// paths: every file the diff names, by its old and new path (a rename, a mode change, a binary and a symlink show
// no + or - line, so the lines alone never see them).
const unquote = p => (p.startsWith('"') ? p.replace(/^"|"$/g, '').replace(/\\(["\\])/g, '$1') : p);
function changes(diff) {
  const lines = [], paths = new Set();
  let from = null, path = null, msg = false, hunk = false; // hunk: inside a patch's lines, where "+++ " is an added line, not a file header
  for (let line of String(diff).split('\n')) {
    // A commit of a log: \0, its message, then \0\0. A message holds no NUL and a diff line never starts with one.
    if (line.startsWith('\0\0')) { msg = false; continue; }
    if (line.startsWith('\0')) { path = null; hunk = false; msg = true; line = line.slice(1); }
    if (msg) { lines.push({ path: '(commit message)', sign: 'm', text: line }); continue; }
    if (line.startsWith('diff ')) hunk = false;
    else if (line.startsWith('@@')) { hunk = true; continue; }
    const cc = /^diff --cc (.+)$/.exec(line); // a merge's own changes
    if (cc) { path = null; paths.add(unquote(cc[1])); continue; }
    const head = /^diff --git (.+)$/.exec(line);
    if (head) {
      path = null;
      // "a/P b/P": the two halves are the same path; a renamed file also has its rename lines.
      const h = head[1], n = (h.length - 5) / 2;
      if (h.startsWith('a/') && Number.isInteger(n) && h.slice(2, 2 + n) === h.slice(h.length - n)) paths.add(unquote(h.slice(2, 2 + n)));
      else for (const m of /^"?a\/(.*?)"? "?b\/(.*?)"?$/.exec(h)?.slice(1) ?? [h]) paths.add(m);
      continue;
    }
    const move = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
    if (move) { paths.add(unquote(move[1])); continue; }
    if (!hunk && line.startsWith('--- ')) { from = unquote(line.slice(4)).replace(/^a\//, ''); continue; }
    if (!hunk && line.startsWith('+++ ')) { const to = unquote(line.slice(4)).replace(/^b\//, ''); path = to === '/dev/null' ? from : to; if (path) paths.add(path); continue; }
    if (path && /^[+-]/.test(line)) lines.push({ path, sign: line[0], text: line.slice(1) });
  }
  return { lines, paths: [...paths] };
}

// The stops of a diff: [{ rule, lines }]. known(host) answers whether the base already names a host.
export async function screenDiff(diff, { protected: protect = [], maxDeletions = MAX_DELETIONS, hosts = [], words = [] } = {}, known = async () => false) {
  const { lines, paths } = changes(diff), stops = [];
  const add = (rule, hit) => hit.length && stops.push({ rule, lines: hit });
  const globs = protect.map(glob), guarded = p => globs.some(g => g.test(p));
  // A protected path stops whatever changed in it; a file with no changed line (a rename, a mode change, a binary) is named by its path.
  add('protected', [...lines.filter(l => guarded(l.path)), ...paths.filter(p => guarded(p) && !lines.some(l => l.path === p)).map(p => ({ path: p, sign: '', text: '(changed)' }))]);
  const removed = lines.filter(l => l.sign === '-');
  if (removed.length - (lines.length - removed.length) > maxDeletions) add('deletions', removed);
  const old = new Set([...hosts.map(h => h.toLowerCase()), ...removed.flatMap(l => hostsOf(l.text))]);
  const fresh = [];
  for (const h of new Set(lines.filter(l => l.sign === '+').flatMap(l => hostsOf(l.text)))) if (!old.has(h) && !(await known(h))) fresh.push(h);
  add('new-host', lines.filter(l => l.sign === '+' && hostsOf(l.text).some(h => fresh.includes(h))));
  add('secret', lines.filter(l => l.sign === '+' && KEY_SHAPES.some(p => p.test(l.text))));
  const hit = s => words.some(w => w.test(s));
  add('private-words', [...lines.filter(l => l.sign !== '-' && hit(l.text)), ...paths.filter(hit).map(p => ({ path: p, sign: 'path', text: p }))]);
  return stops;
}

// The stops of public texts ({ name: text }): one private-words stop naming the texts that hit.
export function screenText(texts, words = []) {
  const hit = Object.entries(texts).filter(([, t]) => t && words.some(w => w.test(String(t)))).map(([name, t]) => ({ path: name, sign: 'text', text: String(t) }));
  return hit.length ? [{ rule: 'private-words', lines: hit }] : [];
}

// The approval key of a set of stops: a hash of every stopped line, exactly.
export const approvalKey = stops => createHash('sha256').update(JSON.stringify(stops.map(s => [s.rule, s.lines.map(l => [l.path, l.sign, l.text])]))).digest('hex');

// The screen's state, for doctor and status: { ok, detail }. No list set means private words are not screened; a list
// that cannot be read means every outbound push and text refuses.
export function screenState(screen = {}) {
  let words;
  try { words = screen.wordsFile ? `${privateWords(screen.wordsFile).length} private word patterns` : 'no private word list set, so private words are not screened'; }
  catch (e) { return { ok: false, detail: e.message }; }
  return { ok: true, detail: `${words}; ${screen.protected?.length ?? 0} protected paths, deletion cap ${screen.maxDeletions ?? MAX_DELETIONS}` };
}

// The history screen, run before a repository goes public: each commit on any ref whose message, added lines or
// file names hold a private word, as { commit, where }. With no word list it refuses: an empty answer would mean clean.
export async function screenHistory(repo, words, run) {
  if (!words.length) throw refusal('no private word list is set (screen.wordsFile)');
  const log = String(await run('git', ['-C', repo, ...logArgs('%H%n'), '--all'], { whole: true }));
  const hit = s => words.some(w => w.test(s));
  const out = [];
  for (const chunk of log.split(/^\0(?!\0)/m).slice(1)) {
    const [commit, ...rest] = chunk.split('\n'), body = rest.join('\n');
    const { lines, paths } = changes(`\0${body}`);
    const where = [lines.some(l => l.sign === 'm' && hit(l.text)) && 'message', lines.some(l => l.sign === '+' && hit(l.text)) && 'added lines',
      paths.some(hit) && 'file names'].filter(Boolean);
    if (where.length) out.push({ commit, where });
  }
  return out;
}
