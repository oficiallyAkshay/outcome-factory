// The instructions of an agent step: the shipped file of the running engine (template/index/<name>.md, read at the step) is the
// base, and the board's own file (<config folder>/index/<name>.md) is an overlay the engine never writes. A line of the overlay that
// no release ever shipped (template/index/shipped-lines.json, built by scripts/shipped-lines.mjs) is a local line; the text given is
// the base, then the local lines under their own headings in a section that wins over the base. A line of the overlay that a
// release shipped, now or earlier, is dropped: the base has the current lines, and a retired line stays retired. A local line
// that is an edited copy of a shipped line is still given, and is listed in one alarm (engine:instructions-edited).
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SHIPPED = fileURLToPath(new URL('../template/index', import.meta.url));
export const LIST = 'shipped-lines.json';
export const LOCAL_HEADING = '## Local rules (these win over the lines above)';
export const EDITED = 'instructions-edited', UNREADABLE = 'instructions-unreadable';

// The near-copy rule of two texts (src/fixes.mjs nearCopy uses it for titles): at least NEAR of the words of the two together are in both,
// and each has at least MIN_WORDS. This file imports no engine file, so an adapter can import it.
export const SMALL = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'its', 'fix', 'from', 'into', 'two']);
export const NEAR = 0.7, MIN_WORDS = 3;
// The words of a text that say what it is about: no small word; a number always counts.
export const wordsOf = text => new Set(String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(w => /\d/.test(w) || (w.length > 2 && !SMALL.has(w))));
// Two texts that name other numbers (a round, a count) are other work, whatever else they share.
export function nearWords(x, y) {
  const both = [...x].filter(w => y.has(w)).length, apart = [...x, ...y].filter(w => /\d/.test(w) && !(x.has(w) && y.has(w)));
  return x.size >= MIN_WORDS && y.size >= MIN_WORDS && !apart.length && both / (x.size + y.size - both) >= NEAR;
}

// Files that carry one shared part after their own text (the owner-question rules have one home), and the sections of a file that
// only some modes read: { "<file>.md": { "<section heading>": [modes that get it] } }; a section not listed goes to every mode.
export const PARTS = { 'build.md': ['owner-question.md'], 'review.md': ['review-filing.md', 'owner-question.md'] };
// The browser part of the files an agent may use it in: the paragraph for a run that has the need (its tabs are signed in), else one sentence
// that names the known apps (settings: adapters.agent.browser.apps), and with no app in the settings nothing at all.
export const BROWSER_FILES = ['build.md', 'audit.md', 'review.md'];
export const BROWSER_PART = 'signed-in-browser.md', BROWSER_ASK = 'signed-in-browser-ask.md';
export const MODES = {
  'review.md': {
    'Hand-off at close': ['whole'], 'Pull request kind': ['whole', 'line'], 'Feature note': ['whole', 'line'], 'Line review': ['line'],
    'Whole review': ['whole', 'watch'], 'Watch': ['whole', 'watch'], 'Audit rounds': ['whole'], 'Lines about something seen': ['whole', 'line'],
    'Line order': ['whole', 'line', 'watch'], 'Filing': ['whole', 'filing'], 'Completion audit': ['whole'],
  },
};
// The mode of an outcome review run, from the earlier step outputs: a filing-only run, a line review (the lines item has `judge`),
// a watch look (a line is at wait) or the whole review.
export function reviewMode(outputs = {}) {
  if (outputs.filing?.only) return 'filing';
  const item = (Array.isArray(outputs.children) ? outputs.children : []).find(c => c?.kind === 'lines');
  if (Array.isArray(item?.judge)) return 'line';
  return Array.isArray(item?.lines) && item.lines.some(l => l?.state === 'wait') ? 'watch' : 'whole';
}
// The text of a shipped file for a mode: the sections the mode does not read are left out.
function forMode(text, name, mode) {
  const rules = MODES[name];
  if (!mode || !rules) return text;
  let keep = true;
  return text.split('\n').filter(l => { const h = /^## (.*)$/.exec(l); if (h) keep = !rules[h[1].trim()] || rules[h[1].trim()].includes(mode); return keep; }).join('\n');
}

// The proof-writing rules have one home (PROOF_ASK in src/proof-typed.mjs, which the planner reads too; the caller passes it as
// `proof`). A whole review and a filing run are given it in place of {{proof-ask}}; a line review or a watch look, which judge lines that have their proofs, are given a pointer.
const PROOF_POINT = 'The rules of docs/filing.md ("Proof or reason: three questions", "A proof a person can read") hold: a line with neither a proof nor a reason is refused.';
const fillOf = (mode, proof, apps) => ({ 'proof-ask': ['line', 'watch'].includes(mode) ? PROOF_POINT : proof, apps: apps.join(', ') });
const filled = (text, mode, proof, apps = []) => text.replace(/\{\{([\w-]+)\}\}/g, (m, k) => fillOf(mode, proof, apps)[k] ?? m);

const body = text => String(text).split('\n').map(l => l.trimEnd()).filter(l => l.trim());
const isHeading = l => /^#{1,6}\s/.test(l);
const read = f => { try { return { text: readFileSync(f, 'utf8') }; } catch (e) { return e.code === 'ENOENT' ? { missing: true } : { error: e.code ?? e.message }; } };

// Every line any release shipped, { "<file>.md": [line] }; an unreadable list is empty (the check counts that as a fault).
export function shippedLines(shipped = SHIPPED) {
  try { return JSON.parse(readFileSync(join(shipped, LIST), 'utf8')); } catch { return {}; }
}

// The text of a board's index file as an agent reads it. `file` is the board's file; the shipped file of its name is its base when
// the file sits in a folder named index and the engine ships one of that name; any other file is read as it is.
// Returns { text, composed, base, ownLines, edited, unreadable }: text null when neither file exists; base the shipped lines; ownLines the
// board's own lines in order; edited [{ line, current, older }]; unreadable the read error of a board file that exists and cannot be read.
export function composeIndex({ file, shipped = SHIPPED, list = shippedLines(shipped), mode = null, proof = null, browser = null }) {
  const name = basename(file), own = read(file), ship = basename(dirname(file)) === 'index' ? read(join(shipped, name)) : { missing: true };
  if (ship.text == null) return { text: own.text ?? null, composed: false, base: [], ownLines: [], edited: [], unreadable: own.error ?? null };
  const apps = (browser?.apps ?? []).map(String).filter(Boolean), pick = !BROWSER_FILES.includes(name) || !browser ? [] : browser.need ? [BROWSER_PART] : apps.length ? [BROWSER_ASK] : [];
  const parts = [...(PARTS[name] ?? []), ...pick].map(n => read(join(shipped, n)).text ?? '').filter(Boolean);
  const whole = [ship.text.trimEnd(), ...parts.map(x => x.trimEnd())].join('\n\n') + '\n', used = filled(forMode(whole, name, mode), mode, proof, apps);
  const base = body(used), ever = new Set([...(list[name] ?? []), ...body(whole)]);
  // The local lines, each group under the heading it sat under in the board's file (a shipped heading is only a place).
  const groups = new Map();
  let heading = null;
  for (const l of own.text ? body(own.text) : []) {
    if (isHeading(l)) { heading = l; continue; }
    if (!ever.has(l)) groups.set(heading, [...(groups.get(heading) ?? []), l]);
  }
  const ownLines = [...groups.values()].flat();
  const text = ownLines.length
    ? `${used.trimEnd()}\n\n${LOCAL_HEADING}\n${[...groups].map(([h, ls]) => [h, ...ls].filter(Boolean).join('\n')).join('\n\n')}\n`
    : used;
  return { text, composed: true, base, ownLines, edited: editedOf(ownLines, base, [...ever]), unreadable: own.error ?? null };
}

// The local lines that are edited copies of a shipped line (the rule of nearCopy), each with the current shipped line it most
// resembles (older: it only resembles a line of an earlier release).
function editedOf(ownLines, current, all) {
  const words = new Map(), of = l => words.get(l) ?? (words.set(l, wordsOf(l)), words.get(l));
  const out = [];
  for (const line of ownLines) {
    const mine = of(line), near = pool => pool.find(s => nearWords(mine, of(s)));
    const now = near(current), then = now ?? near(all);
    if (then) out.push({ line, current: then, older: !now });
  }
  return out;
}

// Over every shipped file: the edited copies of a board's index folder (file, line, the shipped line) and the files that cannot be read.
export function scanIndex(dir, shipped = SHIPPED) {
  const edited = [], unreadable = [], list = shippedLines(shipped);
  if (!existsSync(shipped)) return { edited, unreadable };
  for (const name of readdirSync(shipped).filter(n => n.endsWith('.md')).sort()) {
    const c = composeIndex({ file: join(dir, name), shipped, list });
    if (c.unreadable) unreadable.push(`index/${name}`);
    for (const e of c.edited) edited.push({ file: `index/${name}`, ...e });
  }
  return { edited, unreadable };
}

const quote = s => JSON.stringify(s);
// One entry for each edited copy, its line beside the shipped line, in a fixed order: the text changes only when the set changes.
export const editedText = edited => edited.map(e => `${e.file}: your line ${quote(e.line)} is an edited copy of the ${e.older ? 'earlier shipped' : 'current shipped'} line ${quote(e.current)}. Keep it, rewrite it or delete it.`).join('\n');
export const unreadableText = files => `${files.join(', ')} cannot be read, so the agent got the shipped instructions alone.`;

// Raises, changes or clears the two alarms for a board's index folder (`fault` and `healed` are the engine's pair). An alarm that
// already holds the same text is left as it is, so the owner is told once.
export function raiseInstructionAlarms(db, dir, { fault, healed, shipped = SHIPPED }) {
  const { edited, unreadable } = scanIndex(dir, shipped);
  const have = key => { try { return db.alarms().find(a => a.key === `engine:${key}`)?.text ?? null; } catch { return null; } };
  const put = (key, text, raise) => { if (text == null) healed(db, key); else if (have(key) !== `${key}: ${text}`) raise(text); };
  put(EDITED, edited.length ? editedText(edited) : null, text => fault(db, 'instructions-edited', text));
  put(UNREADABLE, unreadable.length ? unreadableText(unreadable) : null, text => fault(db, 'instructions-unreadable', text));
  return { edited, unreadable };
}

// The counts of one step, from the instruction text the agent was sent (`region`) against the shipped file and the board's file:
// shipped lines missing, local lines missing, lines only an older release shipped that were carried, and edited copies carried
// that the standing alarm (its text) does not quote.
export function sentCounts(region, c, { alarm = '', list = {}, name } = {}) {
  const got = new Set(body(region)), current = new Set(c.base), past = new Set(list[name] ?? []);
  return {
    shippedMissing: c.base.filter(l => !got.has(l)).length,
    localMissing: c.ownLines.filter(l => !got.has(l)).length,
    older: [...got].filter(l => past.has(l) && !current.has(l)).length,
    editedNoAlarm: c.edited.filter(e => got.has(e.line) && !alarm.includes(quote(e.line))).length,
  };
}
const COUNTS = ['shippedMissing', 'localMissing', 'older', 'editedNoAlarm'];

// `outcome-factory instructions check`: the sum of the counts of the agent steps with an index file in the last 24 hours, plus 1 for
// each such step with no record, plus 1 when there were no such steps or the list of shipped lines is empty. It changes nothing.
export function checkInstructions(db, { shipped = SHIPPED, now = Date.now() } = {}) {
  const steps = db.instructionSteps(now - 24 * 3600_000);
  let sum = 0;
  for (const s of steps) {
    let r = null;
    try { r = s.record ? JSON.parse(String(db.blob(s.record)?.data ?? 'null')) : null; } catch {}
    sum += r ? COUNTS.reduce((n, k) => n + (Number(r[k]) || 0), 0) : 1;
  }
  const empty = !Object.values(shippedLines(shipped)).some(v => v.length);
  return sum + (steps.length === 0 || empty ? 1 : 0);
}
