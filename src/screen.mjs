// The outbound screen (rule 5): before the engine pushes or writes anything public, it reads what would leave.
// A diff stops on a protected path, too many removed lines, a host the base never named, or a private word; a public
// text (branch name, pull request title and body, ticket text, comment) stops on a private word. A stop is approved
// once for its exact lines (a hash), so a new diff needs a new approval. When unsure (an unreadable word list, a
// diff that cannot be read) it refuses.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { choiceOf } from './questions.mjs';

export const MAX_DELETIONS = 150; // net removed lines a change may carry without an approval
export const APPROVE = 'Approve', REFUSE = 'Refuse';

// The private words: one regular expression a line (a line starting # is a comment), from a file kept outside the
// repository. A file that is set but unreadable throws, so the screen refuses.
export function privateWords(file) {
  if (!file) return [];
  try {
    return readFileSync(file, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => new RegExp(l, 'i'));
  } catch (e) { throw refusal(`the private word list cannot be read: ${e.message}`); }
}

const refusal = reason => Object.assign(new Error(`outbound screen refused: ${reason}`), { kind: 'refused' });
const glob = g => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?|\*|\?/g, m => ({ '?': '[^/]', '*': '[^/]*', '**/': '(.*/)?' })[m] ?? '.*')}$`);
const HOST = /\b(?:https?|wss?|ftp):\/\/([a-z0-9.-]+\.[a-z]{2,})/gi;
const hostsOf = text => [...text.matchAll(HOST)].map(m => m[1].toLowerCase());

// The changed lines of a unified diff: { path, sign, text } for each added (+) or removed (-) line.
export function changedLines(diff) {
  const out = [];
  let from = null, path = null;
  for (const line of String(diff).split('\n')) {
    if (line.startsWith('--- ')) { from = line.slice(4).replace(/^a\//, ''); continue; }
    if (line.startsWith('+++ ')) { const to = line.slice(4).replace(/^b\//, ''); path = to === '/dev/null' ? from : to; continue; }
    if (path && /^[+-]/.test(line)) out.push({ path, sign: line[0], text: line.slice(1) });
  }
  return out;
}

// The stops of a diff: [{ rule, lines }]. known(host) answers whether the base already names a host.
export async function screenDiff(diff, { protected: paths = [], maxDeletions = MAX_DELETIONS, hosts = [], words = [] } = {}, known = async () => false) {
  const lines = changedLines(diff), stops = [];
  const add = (rule, hit) => hit.length && stops.push({ rule, lines: hit });
  const globs = paths.map(glob);
  add('protected', lines.filter(l => globs.some(g => g.test(l.path))));
  const removed = lines.filter(l => l.sign === '-');
  if (removed.length - (lines.length - removed.length) > maxDeletions) add('deletions', removed);
  const old = new Set([...hosts.map(h => h.toLowerCase()), ...removed.flatMap(l => hostsOf(l.text))]);
  const fresh = [];
  for (const h of new Set(lines.filter(l => l.sign === '+').flatMap(l => hostsOf(l.text)))) if (!old.has(h) && !(await known(h))) fresh.push(h);
  add('new-host', lines.filter(l => l.sign === '+' && hostsOf(l.text).some(h => fresh.includes(h))));
  const hit = s => words.some(w => w.test(s));
  add('private-words', [...lines.filter(l => l.sign === '+' && hit(l.text)), ...[...new Set(lines.map(l => l.path))].filter(hit).map(p => ({ path: p, sign: 'path', text: p }))]);
  return stops;
}

// The stops of public texts ({ name: text }): one private-words stop naming the texts that hit.
export function screenText(texts, words = []) {
  const hit = Object.entries(texts).filter(([, t]) => t && words.some(w => w.test(String(t)))).map(([name, t]) => ({ path: name, sign: 'text', text: String(t) }));
  return hit.length ? [{ rule: 'private-words', lines: hit }] : [];
}

// The approval key of a set of stops: a hash of every stopped line, exactly.
export const approvalKey = stops => createHash('sha256').update(JSON.stringify(stops.map(s => [s.rule, s.lines.map(l => [l.path, l.sign, l.text])]))).digest('hex');

// Let the stops through only with an approval of this exact key. With none, the run stops with a typed question
// (Approve or Refuse) that carries the key; a Refuse answer is a refusal with the reason. A private word is never
// quoted in the question, nor a file name that may hold one.
export function cleared(db, ticket, stops) {
  if (!stops.length) return;
  const key = approvalKey(stops);
  const q = db.entries(ticket, 'question').find(e => e.body?.screen === key);
  const a = q && db.entries(ticket, 'answer').find(x => x.round === q.round);
  const reason = stops.map(s => `${s.rule} (${s.lines.length} ${s.lines.length === 1 ? 'line' : 'lines'})`).join(', ');
  if (choiceOf(q?.body, a?.body) === APPROVE) return;
  if (a) throw refusal(`${reason}; the owner refused`);
  const quote = s => s.rule === 'private-words' ? s.lines.map(l => (l.sign === 'text' ? `the ${l.path} holds a private word` : 'a changed line or file name holds a private word'))
    : s.rule === 'deletions' ? [`${s.lines.length} removed lines`] : s.lines.map(l => `${l.path} ${l.sign}${l.text}`);
  const text = [`The outbound screen stopped this change: ${reason}.`, ...[...new Set(stops.flatMap(quote))]].join('\n');
  throw Object.assign(new Error(`outbound screen stopped: ${reason}`), { blocked: true, question: { text, choices: [APPROVE, REFUSE], screen: key, class: 'security', suggestion: REFUSE, evidence: `the screen's rules that stopped it: ${reason}` } });
}

// The history screen, run before a repository goes public: each commit on any ref whose message, added lines or
// file names hold a private word, as { commit, where }. With no word list it refuses: an empty answer would mean clean.
export async function screenHistory(repo, words, run) {
  if (!words.length) throw refusal('no private word list is set (screen.wordsFile)');
  const log = String(await run('git', ['-C', repo, 'log', '--all', '-p', '--no-color', '--no-ext-diff', '-U0', '--format=%x00%H%n%B']));
  const hit = s => words.some(w => w.test(s));
  const out = [];
  for (const chunk of log.split('\0').slice(1)) {
    const [commit, ...rest] = chunk.split('\n'), body = rest.join('\n'), at = body.search(/^diff --git /m);
    const lines = changedLines(at < 0 ? '' : body.slice(at));
    const where = [hit(at < 0 ? body : body.slice(0, at)) && 'message', lines.some(l => l.sign === '+' && hit(l.text)) && 'added lines',
      lines.some(l => hit(l.path)) && 'file names'].filter(Boolean);
    if (where.length) out.push({ commit, where });
  }
  return out;
}
