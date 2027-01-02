// `outcome-factory proof convert [--apply]`: the one pass over the old proofs of open outcomes (src/proof-check.mjs judgedNumbers lists
// them). It reuses the code reader of src/proof-read.mjs (codeRead), never a new reader. For each counted typed proof it reads the
// source by code once and compares the number with the last agent reading:
//   - the two agree: the code reading is stored, so the line stops counting;
//   - they differ on a source that has a selector to choose (not a command): the selector is rewritten to one that gives the agent's
//     number from the same text, then read again and stored. With none, the line's reason says so;
//   - code cannot read the source, or a command's number differs: the line's reason is recorded on its outcome, naming the source
//     type or the selector it lacks, so the audit lists the line as an exception.
// A judged-text proof that stays and has no `measure` gets one, in the words of its line.
// A judged yes proof that names no evidence (src/proof-check.mjs noEvidence) gets the evidence its words name, when code can read and
// fingerprint it (a pull request of a named repository, a web page); else its reason on the outcome says what the proof lacks.
// Without `apply` nothing is written: the pass only reports what it would do.
import { trackerOf } from '../adapters/tracker/index.mjs';
import { alarmed } from './engine-alarm.mjs';
import { judgedNumbers, noEvidence, rewordedNumber } from './proof-check.mjs';
import { codeRead } from './proof-read.mjs';
import { sourceText, ENGINE_MACHINE, proofFaults } from './proof-typed.mjs';
import { selectValue } from './proof-select.mjs';
import { reasonsOf, reasonKey } from './proof-write.mjs';
import { syncCheckouts } from './repo-sync.mjs';
import { lockOn } from './proof-watch.mjs';
import { READERS, defaultContext } from './proof-code-read.mjs';

const blank = v => typeof v !== 'string' || !v.trim();
const MAX_DEPTH = 4, MAX_TEXT = 40, MEASURE_MAX = 120;

// Every selector a JSON text can give a number for, with its value: count of the whole list and of each list at a path, each number
// or yes-or-no field, and each short text as `field:<path>=<text>` (1 for the text it holds). Paths use array index 0 only.
export function candidates(text) {
  let json;
  try { json = JSON.parse(text); } catch { return []; }
  const out = [];
  if (Array.isArray(json)) out.push({ select: 'count:', value: json.length });
  const walk = (v, path, depth) => {
    if (Array.isArray(v)) { if (path) out.push({ select: `count:${path}`, value: v.length }); if (v.length && depth < MAX_DEPTH) walk(v[0], path ? `${path}.0` : '0', depth + 1); return; }
    if (v && typeof v === 'object') { if (depth < MAX_DEPTH) for (const [k, x] of Object.entries(v)) if (!/[.=]/.test(k)) walk(x, path ? `${path}.${k}` : k, depth + 1); return; }
    if (typeof v === 'number' && Number.isFinite(v)) out.push({ select: `field:${path}`, value: v });
    else if (typeof v === 'boolean') out.push({ select: `field:${path}`, value: Number(v) }, { select: `field:${path}=${v}`, value: 1 });
    else if (typeof v === 'string' && v && v.length <= MAX_TEXT && !v.includes('\n')) out.push({ select: `field:${path}=${v}`, value: 1 });
  };
  walk(json, '', 0);
  return out;
}

// The selector among the candidates that gives `want`, best first: the same kind as the stored selector, a last path word the agent's
// own words use, then the shorter path.
export function chooseSelector(text, want, { was = '', saw = '' } = {}) {
  const kind = s => s.split(':')[0], last = s => (s.split(':')[1] ?? '').split('=')[0].split('.').filter(x => !/^\d+$/.test(x)).at(-1) ?? '';
  const score = c => (kind(c.select) === kind(was) ? 4 : 0) + (last(c.select) && saw.toLowerCase().includes(last(c.select).toLowerCase().replace(/_/g, ' ')) ? 2 : 0) - c.select.length / 1000;
  const hit = candidates(text).filter(c => String(c.value) === String(want)).sort((a, b) => score(b) - score(a))[0];
  return hit?.select ?? null;
}

// The measure of a judged proof that stays: the claim of its line, in plain words (a "yes" target reads the measure as the whole claim).
export function judgedMeasure(title) {
  const t = String(title ?? '').split('\n')[0].replace(/\s*\\?\[[a-z0-9][a-z0-9-]*\\?\]\s*$/, '').trim().replace(/[.:]+$/, '');
  return t ? `${t[0].toLowerCase()}${t.slice(1)}`.slice(0, MEASURE_MAX) : null;
}

const agentRead = (db, o, n) => db.checkIns(o, n).filter(c => c.unread !== true && typeof c.skipped !== 'string' && c.value != null && c.saw).at(-1);
const codeReading = (db, o, n, p) => db.checkIns(o, n).filter(c => c.unread !== true && typeof c.skipped !== 'string' && c.value != null && !c.saw && c.source === sourceText(p)).at(-1);

// The typed sources a judged proof's words name that code can fingerprint, at most EVIDENCE_MAX: a pull request written as
// `owner/name#12` or `owner/name pull request 12`, and each web address. Pure.
export function evidenceNamed(...words) {
  const t = words.map(w => String(w ?? '')).join('\n'), out = [], seen = new Set();
  const add = (key, e) => { if (!seen.has(key)) { seen.add(key); out.push(e); } };
  for (const m of t.matchAll(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:#|\s+(?:pull request|PR)\s+#?)(\d+)\b/gi)) add(`pr:${m[1]}#${m[2]}`, { type: 'pull-request', repo: m[1], number: Number(m[2]), select: 'field:merged' });
  for (const m of t.matchAll(/https?:\/\/[^\s)>\]"'`]+/g)) { const url = m[0].replace(/[.,;:]+$/, ''); add(`url:${url}`, { type: 'web-page', url, read: 'the page text', select: 'match:.' }); }
  return out.slice(0, 5);
}

// Records the line's reason on its outcome, keyed by the line's title: it replaces an older reason of the same line.
function reasonFor(db, outcome, title, reason) {
  const have = reasonsOf(db, outcome);
  have.set(reasonKey(title), reason);
  db.kvJson(`lineReasons:${outcome}`, Object.fromEntries(have));
}

const LACKS = 'No evidence code can read: the line names no pull request or web page to fingerprint, so an agent reads the question once a day.';
export const REPORT_TICKET = 'OSS-4660';

// The open lines whose recorded reason is the no-evidence one, in board order. A line an earlier pass reasoned is listed too.
export function lackingLines(db) {
  const out = [];
  for (const t of db.tickets()) {
    const why = reasonsOf(db, t.id);
    for (const l of db.lines(t.id)) if (l.state !== 'met' && why.get(reasonKey(l.text)) === LACKS) out.push({ outcome: t.id, line: l.line, title: String(l.text ?? '').split('\n')[0] });
  }
  return out;
}

// The last typed source an edit moved a line away from (a source of another type than judged-text), or null.
const typedBefore = l => (Array.isArray(l.edits) ? l.edits : []).flatMap(e => e.changes ?? []).filter(c => c.field === 'source' && c.from?.type && c.from.type !== 'judged-text').at(-1)?.from ?? null;

// A number target that an agent still reads gets its typed proof (a source with a selector that gives the last agent reading, checked
// once by code), else the reason on its outcome names what code lacks to read it. `was` is { target, source }; `lead` starts each reason.
// The number target is kept as it is: it is never turned into a judged yes.
async function settleTyped(db, r, l, title, was, lead, { apply, out, note, run, sync, ctx }) {
  const agent = agentRead(db, r.outcome, r.line);
  const say = why => { if (apply) reasonFor(db, r.outcome, title, why); out.reasoned++; note(r, `reason: ${why}`); };
  const type = was.source?.type;
  if (!type || !READERS[type]) return say(`${lead} no typed source code can read is on record for this line, so the judged-text source stays with an agent, which code lacks a selector to replace.`);
  let proof = { ...l.proof, target: was.target, source: was.source, readOn: type === 'command' ? ENGINE_MACHINE : l.proof.readOn };
  if (proofFaults(proof, { select: true }).length) {
    const text = type === 'command' ? null : await READERS[type](was.source, ctxOf({ run, ctx })).catch(() => null);
    const select = text == null || !agent ? null : chooseSelector(text, agent.value, { was: was.source.select ?? '', saw: String(agent.saw ?? '') });
    if (!select) return say(`${lead} the ${type} source has no selector code can run that gives the number, so an agent reads it.`);
    proof = { ...proof, source: { ...was.source, select } };
    if (proofFaults(proof, { select: true }).length) return say(`${lead} the ${type} source has no selector code can run that gives the number, so an agent reads it.`);
  }
  const c = await codeRead(proof, { run, sync, ctx });
  if (c.unread) return say(`${lead} code cannot read the ${type} source now: ${String(c.reason).replace(/\s+/g, ' ').slice(0, 200)}`);
  if (agent && String(agent.value) !== String(c.value)) return say(`${lead} the ${type} source gives ${c.value} by code and the agent read ${agent.value}, so an agent reads it.`);
  if (apply) {
    db.setTypedProof(r.outcome, r.line, proof, 'engine');
    const now = db.now();
    db.addCheckIns(r.outcome, r.line, [{ value: c.value, method: c.method, source: sourceText(proof), made: now, began: now }]);
  }
  out.restored++; note(r, `typed proof restored: ${type}, code reads ${c.value}`);
}

const REWORDED = 'A number reworded as a judged yes:';
const settleReworded = (db, r, l, title, ctx) => { const was = rewordedNumber(l); return settleTyped(db, r, l, title, was, REWORDED, ctx); };

// The reason of a line the audit counts as still needing an agent starts with this, so the report ticket comment can list it.
export const STILL = 'Still with an agent:';
// A judged-text proof with a number target takes the last typed source an edit moved it away from; a typed source with no selector
// is read as it is. Either gets a selector that gives the last agent reading, else a reason that names what code lacks.
async function settleStill(db, r, l, title, ctx) {
  const p = l.proof;
  if (p.source.type === 'judged-text') {
    await settleTyped(db, r, l, title, { target: p.target, source: typedBefore(l) }, `${STILL} a number target on a judged-text source:`, ctx);
    // A judged-text proof that stays also gets its measure now, so the audit counts it no more after this pass.
    const now = db.lines(r.outcome).find(x => x.line === r.line)?.proof, measure = judgedMeasure(title);
    if (ctx.apply && measure && now?.source?.type === 'judged-text' && blank(now.measure)) db.setTypedProof(r.outcome, r.line, { ...now, measure }, 'engine');
    return;
  }
  return settleTyped(db, r, l, title, { target: p.target, source: p.source }, STILL, ctx);
}

// The open lines whose recorded reason is one of a still row, in board order.
export function stillLines(db) {
  const out = [];
  for (const t of db.tickets()) {
    const why = reasonsOf(db, t.id);
    for (const l of db.lines(t.id)) { const w = l.state !== 'met' ? why.get(reasonKey(l.text)) : null; if (typeof w === 'string' && w.startsWith(STILL)) out.push({ outcome: t.id, line: l.line, title: String(l.text ?? '').split('\n')[0], why: w.slice(STILL.length).trim() }); }
  }
  return out;
}

// The pass. opts: comment (async (ticket, text, key): the tracker's comment, called once on `reportTo` with every line that stays an
// exception, whether this pass or an earlier one reasoned it), apply (write), ctx and run/sync (passed to codeRead), parentJob, log (one line each). Returns the counts and the lines.
export async function convertOldProofs(db, { apply = false, comment, reportTo = REPORT_TICKET, run, sync = syncCheckouts, ctx, parentJob, log = () => {} } = {}) {
  const before = judgedNumbers(db, { parentJob }), out = { stored: 0, rewritten: 0, reasoned: 0, restored: 0, measured: 0, locked: 0, before: before.total, lines: [] };
  const note = (r, what) => { out.lines.push({ outcome: r.outcome, line: r.line, what }); log(`${r.outcome}\tline ${r.line}\t${what}`); };
  for (const r of before.rows) {
    const l = db.lines(r.outcome).find(x => x.line === r.line);
    if (!l?.proof) continue;
    const p = l.proof, title = String(l.text ?? '').split('\n')[0];
    if (r.part === 'judged') {
      const measure = judgedMeasure(title);
      if (!measure) continue;
      if (apply) db.setTypedProof(r.outcome, r.line, { ...p, measure }, 'engine');
      out.measured++; note(r, `measure "${measure}"`);
      continue;
    }
    if (r.part === 'reworded') { await settleReworded(db, r, l, title, { apply, out, note, run, sync, ctx }); continue; }
    if (r.part === 'still') {
      if (lockOn(db, r.outcome, l).locked) { out.locked++; note(r, 'locked: left for the next pass'); continue; }
      await settleStill(db, r, l, title, { apply, out, note, run, sync, ctx });
      continue;
    }
    if (r.part !== 'converted') continue;
    if (lockOn(db, r.outcome, l).locked) { out.locked++; note(r, 'locked: left for the next pass'); continue; }
    const type = p.source.type, say = why => { if (apply) reasonFor(db, r.outcome, title, why); out.reasoned++; note(r, `reason: ${why}`); };
    let c = await codeRead(p, { run, sync, ctx });
    const agent = agentRead(db, r.outcome, r.line);
    let proof = p;
    // A source that gives text but not the agent's number (or whose selector fails on it) gets the selector that gives it. A command's
    // number is its whole output: it has no selector to choose.
    if (type !== 'command' && agent && (c.unread || String(agent.value) !== String(c.value))) {
      const text = await READERS[type](p.source, ctxOf({ run, ctx })).catch(() => null);
      const select = text == null ? null : chooseSelector(text, agent.value, { was: p.source.select ?? '', saw: String(agent.saw ?? '') });
      if (select) {
        proof = { ...p, source: { ...p.source, select } };
        if (apply) db.setTypedProof(r.outcome, r.line, proof, 'engine');
        out.rewritten++; note(r, `selector ${p.source.select} -> ${select}`);
        c = { value: selectValue(select, text), method: `${type} ${select}` };
      } else if (!c.unread) { say(`No selector code can run on this ${type} source gives the agent's reading ${agent.value} (code reads ${c.value} with ${p.source.select}).`); continue; }
    }
    if (c.unread) { say(`Code cannot read this ${type} source now, so an agent's reading stays: ${String(c.reason).replace(/\s+/g, ' ').slice(0, 240)}`); continue; }
    if (type === 'command' && agent && String(agent.value) !== String(c.value)) { say(`The command source gives ${c.value} by code and the agent read ${agent.value}; the command has no selector to change.`); continue; }
    if (apply) {
      const now = db.now();
      db.addCheckIns(r.outcome, r.line, [{ value: c.value, method: c.method, source: sourceText(proof), made: now, began: now }]);
    }
    out.stored++;
    if (!out.lines.some(x => x.outcome === r.outcome && x.line === r.line)) note(r, `code reads ${c.value}`);
  }
  // Judged yes proofs with no evidence: write what code can read, else record what the proof lacks.
  out.noEvidenceBefore = noEvidence(db, { parentJob }).total; out.evidenced = 0; out.lacking = 0;
  for (const r of noEvidence(db, { parentJob }).rows) {
    const l = db.lines(r.outcome).find(x => x.line === r.line), p = l.proof, title = String(l.text ?? '').split('\n')[0];
    const items = evidenceNamed(title, p.source.text, p.source.question);
    const proof = { ...p, source: { ...p.source, evidence: items } };
    const fine = items.length && !proofFaults(proof, { select: true }).length;
    const readable = fine && (await Promise.all(items.map(async e => { try { selectValue(e.select, await READERS[e.type](e, ctxOf({ run, ctx }))); return true; } catch { return false; } }))).every(Boolean);
    if (readable) { if (apply) db.setTypedProof(r.outcome, r.line, proof, 'engine'); out.evidenced++; note(r, `evidence ${items.map(e => e.type).join(', ')}`); continue; }
    const why = LACKS;
    if (apply) reasonFor(db, r.outcome, title, why);
    out.lacking++; note(r, `reason: ${why}`);
  }
  // The exceptions are named on the report ticket: each line, and what code lacks to read it.
  out.commented = 0;
  if (apply && comment) {
    const rows = lackingLines(db), still = stillLines(db);
    if (rows.length || still.length) {
      const parts = [];
      if (rows.length) parts.push(`Judged proofs that stay with an agent, because code lacks evidence to read (${rows.length}):\n${rows.map(x => `- ${x.outcome} line ${x.line}: ${x.title.slice(0, 120)}. Code lacks: a pull request, file, page or ticket query named in the line to fingerprint.`).join('\n')}`);
      if (still.length) parts.push(`Number proofs that stay with an agent, because code lacks a typed source or selector to read them (${still.length}):\n${still.map(x => `- ${x.outcome} line ${x.line}: ${x.title.slice(0, 120)}. Code lacks: ${x.why.slice(0, 200)}`).join('\n')}`);
      await comment(reportTo, parts.join('\n\n'), `convert-lacking:${reportTo}`);
      out.commented = rows.length + still.length;
    }
  }
  out.noEvidenceAfter = apply ? noEvidence(db, { parentJob }).total : null;
  out.after = apply ? judgedNumbers(db, { parentJob }).total : null;
  return out;
}

// The context a reader needs, as codeRead builds it.
const ctxOf = ({ run, ctx }) => defaultContext({ machine: ENGINE_MACHINE, ...(run ? { shell: run } : {}), ...(ctx ?? {}) });

// How often the engine runs the pass by itself, in hours (bin/of.mjs, the periodic table): at least once a day.
export const CONVERT_EVERY_HOURS = 6;

// The scheduled pass: the same pass as `proof convert --apply`, on the engine machine, with the same code reader and the same report
// ticket comment. A tracker without comments (the local one) reports nothing. Returns the counts, or throws what the pass threw.
export async function scheduledConvert(db, { tracker, parentJob, run, sync, ctx, log } = {}) {
  const comment = tracker?.comment ? (id, text, key) => tracker.comment(id, text, key) : undefined;
  return convertOldProofs(db, { apply: true, comment, parentJob, run, sync, ctx, log });
}

// The tracker the pass comments on, built from the one descriptor list (adapters/tracker/index.mjs). Only a tracker with
// comments reports; any other kind, or none, gives null. `build` is for a test.
export function convertTracker(config, build) {
  const d = config?.kind ? trackerOf(config.kind) : null;
  if (!d || d.kind !== 'linear') return null;
  return build ? build(config) : d.make({ ...config }, { scope: {} });
}

// What the engine's periodic table runs: the scheduled pass on the tracker of the config. A throw raises the proofConvert alarm.
export const convertPass = (db, getConfig, opts = {}) => alarmed(db, 'proofConvert', async () => {
  const t = getConfig();
  return scheduledConvert(db, { ...opts, tracker: convertTracker(t, opts.build), parentJob: t?.parentJob });
});
