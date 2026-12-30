// The proof check (`outcome-factory proof audit`): one read-only pass over every proof of every open outcome, in every work stream,
// paused ones included. It changes nothing and starts nothing: it reads the engine's store and each proof's source, and returns one
// fault for each thing wrong ({ outcome, line, fault, fix }). A paused work stream is checked the same way, from its definition and
// its reach: the pass starts no run anywhere.
//   - Each field is filled and passes the validator (src/proof-typed.mjs proofFaults), the machine is the engine's own Mac or in its settings.
//   - The source can be reached (reach: the address answers, the file or command exists, the repository is readable).
//   - A chained proof (proof-met) names a line of the outcome that has a proof; an event is one the engine hears (the validator).
//   - The lock on the line's record agrees with the open build tickets under the line (src/proof-look.mjs lockOn).
import { existsSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { http } from '../adapters/outbound.mjs';
import { proofFaults, withEngine, selectFault, sourceText } from './proof-typed.mjs';
import { lockOn } from './proof-look.mjs';
import { byCode } from './proof-read.mjs';
import { processKernel, asksWho } from './github-process.mjs';
import { settled, isGate } from './router.mjs';
import { reasonsOf, reasonKey } from './proof-write.mjs';
import { names } from './proof-unread.mjs';

// The open outcomes, in board order: heads not done or stopped (a parent of other tickets, or a ticket of the review job) with Done-when lines.
export function openOutcomes(db, { parentJob = 'review' } = {}) {
  const all = db.tickets(), parents = new Set(all.map(t => t.parent).filter(Boolean));
  return all.filter(t => !settled(t) && !isGate(t) && (parents.has(t.id) || t.job === parentJob) && db.lines(t.id).length);
}

const FIX = {
  field: 'write the proof again through the proof writer with this field filled and valid',
  machine: m => `add "${m}" to filing.machines in the config, or read the source on a machine listed there`,
  reach: {
    'web-page': 'fix the address, or the page it names',
    file: 'fix the path, or make the file on the machine the proof is read on',
    command: 'fix the command, or install it on the machine the proof is read on',
    repo: 'name a repository of the engine (adapters.repos) or owner/name that this machine can read, or an owner for a user or organisation search',
  },
  chain: 'name the key of a line of this outcome that has a proof',
  lock: 'the engine marks the line again on its next tick; if this stays, the lock record is wrong',
};

// Each fault of the open outcomes' proofs. machines: the config's filing.machines, the engine's own Mac always beside them. repos: the keys of adapters.repos. reach(proof): a
// reason the proof's source cannot be reached, or null (async). parentJob: the tracker's outcome job.
export async function auditProofs(db, { machines = [], repos, reach = async () => null, parentJob = 'review' } = {}) {
  const out = [], known = withEngine(machines);
  for (const o of openOutcomes(db, { parentJob })) {
    const add = (line, fault, fix) => out.push({ outcome: o.id, line, fault, fix });
    const lines = db.lines(o.id);
    for (const l of lines) {
      if (!l.proof) continue;
      const p = l.proof, faults = proofFaults(p, { machines: known, repos });
      for (const f of faults) add(l.line, `${f.field}: ${f.reason}`, f.field === 'readOn' && typeof p.readOn === 'string' ? FIX.machine(p.readOn) : FIX.field);
      const t = p.trigger;
      if (t?.type === 'event' && t.event === 'proof-met' && t.line) {
        const to = lines.find(x => x.key === t.line || String(x.line) === String(t.line));
        if (!to || to.line === l.line) add(l.line, `the chained proof names line "${t.line}", ${to ? 'its own line' : 'which is not a line of this outcome'}`, FIX.chain);
        else if (!to.proof) add(l.line, `the chained proof names line ${to.line}, which has no proof`, FIX.chain);
      }
      if (l.mark && l.state !== 'met') {
        const had = l.mark.lock ?? 0, { waitsFor } = lockOn(db, o.id, l);
        if (had !== waitsFor) add(l.line, `the lock says ${had} open build ticket${had === 1 ? '' : 's'} under the line, but ${waitsFor} ${waitsFor === 1 ? 'is' : 'are'} open`, FIX.lock);
      }
      if (!faults.length) {
        const why = await reach(p);
        if (why) add(l.line, `the source cannot be reached: ${why}`, FIX.reach[p.source.type] ?? FIX.reach.repo);
      }
    }
  }
  return out;
}

// Each open line of an open outcome that has neither a typed proof nor a reason: { outcome, line, text }. A list apart from the faults:
// outcomes filed before the rule show here, and the count of faults does not move for them.
export function bareLines(db, { parentJob = 'review' } = {}) {
  return openOutcomes(db, { parentJob }).flatMap(o => {
    const why = reasonsOf(db, o.id);
    return db.lines(o.id).filter(l => l.state !== 'met' && !l.proof && !why.has(reasonKey(l.text))).map(l => ({ outcome: o.id, line: l.line, text: String(l.text ?? '').split('\n')[0] }));
  });
}

// The old proofs that still need an agent (`proof audit --judged-numbers`): one number, read only, over the open outcomes' lines that are
// open, waiting or met and have a proof. The rules read the proof's shape, never the words of a line. A line counts once, in the first part it fits.
//   still:     code cannot read it yet, so it still waits for an agent to convert it: it is judged-text with a number target, or a typed
//              source with no selector code can run (`select`, src/proof-typed.mjs selectFault), and the outcome lists no exception for it.
//              An exception is the line's reason (the outcome's reasons) when it names the proof's source type or the selector it lacks.
//   converted: code reads it (a typed source with a selector), an agent read it (a check-in with a `saw`), and no code reading of the current
//              source equals that agent reading. A proof no agent read has nothing to convert and is not counted. A code reading is the newest check-in with no `saw`, made for the proof's current source (its source text, type and
//              fields); the stored method's words are never compared.
//   reworded:  a number target reworded as a judged yes (rewordedNumber) while its source is judged-text, with no reason on the outcome.
//   judged:    a judged-text proof that stays (not counted above) with no `measure`, the plain words that name its evidence.
const noSelector = p => byCode(p) && selectFault(p.source.type, p.source.select ?? (p.source.type === 'command' ? 'number' : null)) !== null;
const blank = v => typeof v !== 'string' || !v.trim();
// The one definition of a number reworded as a judged yes, shared by the audit and the conversion pass (src/proof-convert.mjs): the line's
// proof is judged-text with the target "yes", and an edit of it changed the target from a number to "yes". Returns the target it had and
// the last typed source an edit moved away from (or null), else null.
export function rewordedNumber(l) {
  const p = l?.proof;
  if (!p || p.source?.type !== 'judged-text' || p.target !== 'yes') return null;
  const edits = Array.isArray(l.edits) ? l.edits : [];
  const num = edits.flatMap(e => e.changes ?? []).filter(c => c.field === 'target' && c.from && typeof c.from === 'object' && c.to === 'yes').at(-1);
  if (!num) return null;
  const src = edits.flatMap(e => e.changes ?? []).filter(c => c.field === 'source' && c.from?.type && c.from.type !== 'judged-text').at(-1);
  return { target: num.from, source: src?.from ?? null };
}
// rows: one { outcome, line, part, type } for each counted line, in board order.
export function judgedNumbers(db, { parentJob = 'review' } = {}) {
  const n = { still: 0, converted: 0, judged: 0, reworded: 0 }, rows = [];
  const count = (part, o, l) => { n[part]++; rows.push({ outcome: o.id, line: l.line, part, type: l.proof.source.type }); };
  for (const o of openOutcomes(db, { parentJob })) {
    const why = reasonsOf(db, o.id);
    for (const l of db.lines(o.id)) {
      const p = l.proof;
      if (!p || !['open', 'wait', 'met'].includes(l.state) || !p.source) continue;
      const type = p.source.type, numeric = p.target !== null && typeof p.target === 'object';
      const reason = why.get(reasonKey(l.text)) ?? '';
      if (noSelector(p) || (type === 'judged-text' && numeric)) {
        if (!(reason && names(reason, p))) count('still', o, l);
        else if (type === 'judged-text' && blank(p.measure)) count('judged', o, l);
        continue;
      }
      if (rewordedNumber(l)) { if (!reason) count('reworded', o, l); continue; }
      if (byCode(p)) {
        const reads = db.checkIns(o.id, l.line).filter(c => c.unread !== true && typeof c.skipped !== 'string' && c.value != null);
        const agent = reads.filter(c => c.saw).at(-1), code = reads.filter(c => !c.saw && c.source === sourceText(p)).at(-1);
        // The conversion pass (src/proof-convert.mjs) records why code cannot read a line: a reason that names the source type or the selector is an exception.
        if (reason && names(reason, p)) continue;
        if (agent && (!code || String(agent.value) !== String(code.value))) count('converted', o, l);
        continue;
      }
      if (type === 'judged-text' && blank(p.measure)) count('judged', o, l);
    }
  }
  return { ...n, total: n.still + n.converted + n.judged + n.reworded, rows };
}

// The judged proofs that name no evidence (`proof audit --no-evidence`): a judged-text proof (target "yes") with no `source.evidence` is read
// at most once a day (src/proof-print.mjs decideRead). Over the open, waiting and met lines of open outcomes, read by shape. A line whose
// reason names evidence is listed on the repair ticket and is an exception. rows: { outcome, line, hold } and the counts.
export function noEvidence(db, { parentJob = 'review' } = {}) {
  const rows = [];
  for (const o of openOutcomes(db, { parentJob })) {
    const why = reasonsOf(db, o.id);
    for (const l of db.lines(o.id)) {
      const p = l.proof;
      if (!p || !['open', 'wait', 'met'].includes(l.state) || p.source?.type !== 'judged-text' || p.target !== 'yes') continue;
      if (Array.isArray(p.source.evidence) && p.source.evidence.length) continue;
      if (/(?<![\w-])evidence(?![\w-])/i.test(why.get(reasonKey(l.text)) ?? '')) continue;
      rows.push({ outcome: o.id, line: l.line, hold: lockOn(db, o.id, l).open > 0 });
    }
  }
  return { total: rows.length, held: rows.filter(r => r.hold).length, rows };
}

// One line for each fault (outcome, line, fault, fix), then one line for each bare line (`open`, outcome, line, title, fix), then the
// count of faults alone on the last line.
export function auditLines(faults, bare = []) {
  return [...faults.map(f => `${f.outcome}\t${f.line == null ? 'description' : `line ${f.line}`}\t${f.fault}\tfix: ${f.fix}`),
    ...bare.map(b => `open\t${b.outcome}\tline ${b.line}\t${b.text}\thas no proof and no reason\tfix: write a typed proof on the line, or a short reason why merged code alone shows it`), String(faults.length)];
}

// The reach of a proof's source from this machine, read only: a web page's host answers below 500 (a 4xx such as a 404 on a package not
// published yet is the page's 'no' reading, not an unreachable source; a host that does not answer, a DNS failure or a 5xx is), a file exists, a command is on PATH (it
// is never run), a repository answers `gh api repos/<owner/name>`, a github-query's owner scope `gh api users/<owner>` (a user or an organisation). A board query, a metric and judged text have no address to reach.
// repos: the config's adapters.repos ({ name: { github } }). The OS calls are arguments, so tests pass fakes.
// The first program a command line runs, for the reach check (the command is never run). Leading `name=value` words are skipped; `name=$(program ...`
// and a backtick form name the program inside the brackets. null when no program can be named.
export function programOf(command) {
  const words = command.trim().split(/\s+/).filter(Boolean);
  while (words.length) {
    const m = /^[A-Za-z_]\w*=(.*)$/.exec(words[0]);
    if (!m) return words[0];
    const sub = /^(?:\$\(|`)+["']?(.*)$/.exec(m[1]);
    if (sub) { words.shift(); if (sub[1]) return sub[1].replace(/[)`"';|&].*$/, '') || null; continue; }
    const q = /^["']/.exec(m[1])?.[0];
    if (q && !(m[1].length > 1 && m[1].endsWith(q))) { // a quoted value with spaces: skip to the closing quote
      let i = 1; while (i < words.length && !words[i].endsWith(q)) i++;
      words.splice(0, i + 1); continue;
    }
    words.shift();
  }
  return null;
}

export function reachOf({ repos = {}, fetch = globalThis.fetch, exists = existsSync, gh = ghRead, path = process.env.PATH ?? '', home = homedir() } = {}) {
  const local = s => (s.startsWith('~/') ? join(home, s.slice(2)) : s);
  return async p => {
    const s = p.source;
    try {
      if (s.type === 'web-page') {
        const r = await http({ call: 'proof-reach', target: new URL(s.url).host, fetch, timeout: 15_000 }, s.url);
        return r.status >= 500 ? `${s.url} answered ${r.status}` : null;
      }
      if (s.type === 'file') return exists(local(s.path)) ? null : `no file at ${s.path}`;
      if (s.type === 'command') {
        const bin = programOf(s.command);
        if (!bin) return null;
        const found = bin.includes('/') ? exists(local(bin)) : path.split(delimiter).filter(Boolean).some(d => exists(join(d, bin)));
        return found ? null : `the command ${bin} is not on this machine`;
      }
      if (s.type === 'github-query' && 'owner' in s) {
        const err = await gh(`users/${s.owner}`);
        return err ? `the owner ${s.owner} cannot be read: ${err}` : null;
      }
      if (['pull-request', 'ci-check', 'github-query'].includes(s.type)) {
        const slug = repos[s.repo]?.github ?? (/^[\w.-]+\/[\w.-]+$/.test(s.repo) ? s.repo : null);
        if (!slug) return `the repository "${s.repo}" is not one of the engine's repositories and names no owner`;
        const err = await gh(`repos/${slug}`);
        return err ? `the repository ${slug} cannot be read: ${err}` : null;
      }
      return null;
    } catch (e) { return String(e.message ?? e).split('\n')[0]; }
  };
}
const ghRead = path => processKernel().gh(['api', path], { timeout: 20_000, own: asksWho(path) }).then(() => null, e => String(e.err || e.message).trim().split('\n')[0]);
