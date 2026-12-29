// The board facts a step on another machine may read (a step's `facts` list). The engine reads them here, read only, and gives
// them to the step in its prompt, so the step goes on where it is and needs no door into the engine.
//   status             the ticket counts by stage, the guard reason, the stopped tickets and the engine alarms' count
//   alarms             each open alarm: key and text
//   cells              the runs on each kind of cell, and each Railway cell's id, state and run
//   ticket:<id>        one ticket (an outcome too) with its children and the runs of both
//   outcome:<id>       the same
//   settings:<a>,<b>   the named settings only, each a path under a listed root (SETTINGS below)
// Never read: a token, a secret, a key, a password, or the whole settings file. A name that asks for one is refused with its
// reason, and nothing of it is read. Every text is masked like each other text that leaves (src/secrets.mjs).
import { mask, readCounts } from './secrets.mjs';
import { offStatus } from './limiter.mjs';
import { cells } from './place.mjs';
import { limitedKeys } from '../adapters/hosts.mjs';
import { CELL, LIMIT } from './burst.mjs';

// The settings a step may name, each one path (a longer path under it is read too). Nothing else is a setting it can read.
export const SETTINGS = ['remoteSlots.slots', 'remoteSlots.timeoutMin', 'remoteSlots.downSec', 'remoteSlots.guard', 'remoteSlots.steps', 'burst.cells', 'burst.maxCells', 'model', 'models', 'promptBudget', 'limits'];
const SECRETISH = /token|secret|key|pass(?:word|wd)?\b|credential|cookie|auth|bearer|vault/i;
const NAME = /^[\w.#-]{1,80}$/;
const RUNS = 40; // the most runs of one ticket and its children it reads, the newest first

const row = r => ({ id: r.id, ticket: r.ticket, job: r.job, lane: r.lane ?? null, state: r.state, started: r.started, ended: r.ended ?? null });

// A value with every key that names a secret taken out, at any depth.
const clean = v => Array.isArray(v) ? v.map(clean) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !SECRETISH.test(k)).map(([k, x]) => [k, clean(x)])) : v;
const at = (o, path) => path.split('.').reduce((x, k) => (x != null && typeof x === 'object' && Object.hasOwn(x, k) ? x[k] : undefined), o);

// One named setting: its words refused with the reason, or its value.
function setting(name, have) {
  if (!name || name === '*' || /^(?:all|config|settings|env|environment)$/i.test(name)) return { refused: 'the whole settings file is never given: name each setting' };
  if (!/^[\w.]{1,80}$/.test(name)) return { refused: 'a setting is named by its path of words' };
  if (name.split('.').some(k => SECRETISH.test(k))) return { refused: 'a token, a secret, a key or a password is never given' };
  if (!SETTINGS.some(s => name === s || name.startsWith(`${s}.`))) return { refused: `no such setting to read (readable: ${SETTINGS.join(', ')})` };
  const v = at(have, name);
  return { value: v === undefined ? null : clean(v) };
}

// readFacts(names, { db, settings }): { text, refused: [{ name, why }] }. `settings`: the live settings as an object
// ({ remoteSlots, burst, model, models, promptBudget }); the cell limits the owner set in the app are read from the database.
export function readFacts(names, { db, settings = {} } = {}) {
  const out = [], refused = [];
  const no = (name, why) => { refused.push({ name, why }); out.push(`${name}: refused: ${why}`); };
  const limits = Object.fromEntries(limitedKeys().map(k => [k, db.kv(`${LIMIT}${k}`) === null ? null : Number(db.kv(`${LIMIT}${k}`))]));
  const have = { ...settings, limits };
  for (const raw of [names ?? []].flat()) {
    const name = String(raw ?? '').trim();
    const [kind, ...rest] = name.split(':'), arg = rest.join(':').trim();
    if (kind === 'status' && !arg) {
      out.push(`status: ${JSON.stringify({ stages: db.stageCounts(), guard: db.guardReason() ?? null, stopped: db.stoppedIds(), limiterOff: offStatus(db), engineAlarms: db.alarms().filter(a => a.key.startsWith('engine:')).length, opReads24h: readCounts() })}`);
    } else if (kind === 'alarms' && !arg) {
      out.push(`alarms: ${JSON.stringify(db.alarms().map(a => ({ key: a.key, ticket: a.ticket ?? null, text: String(a.text).slice(0, 500) })))}`);
    } else if (kind === 'cells' && !arg) {
      const c = cells(db), ids = l => l.map(r => r.id);
      const burst = db.kvKeys(CELL).map(k => { try { const { id, state, run } = db.kvJson(k); return { id, state, run: run ?? null }; } catch { return null; } }).filter(Boolean);
      out.push(`cells: ${JSON.stringify({ local: ids(c["local"]), remote: ids(c.remote), burst: ids(c.burst), railway: burst })}`);
    } else if ((kind === 'ticket' || kind === 'outcome') && NAME.test(arg)) {
      const t = db.ticket(arg);
      if (!t) { no(name, 'no such ticket'); continue; }
      const kids = db.children(arg), ids = [arg, ...kids.map(k => k.id)];
      const runs = ids.flatMap(id => db.runsOf(id)).sort((a, b) => b.started - a.started).slice(0, RUNS).map(row);
      out.push(`${kind} ${arg}: ${JSON.stringify({ id: t.id, title: t.title, stage: t.stage, parent: t.parent ?? null, job: t.job ?? null, blockers: t.blockers, children: kids.map(k => ({ id: k.id, title: k.title, stage: k.stage })), runs })}`);
    } else if (kind === 'settings') {
      const list = arg.split(',').map(s => s.trim());
      for (const n of list) { const s = setting(n, have); if (s.refused) no(`settings:${n}`, s.refused); else out.push(`setting ${n}: ${JSON.stringify(s.value)}`); }
    } else no(name, 'not a fact a step may read (status, alarms, cells, ticket:<id>, outcome:<id>, settings:<name>,...)');
  }
  return { text: mask(out.join('\n')), refused };
}

// The part of the prompt a remote step gets for its `facts` list, or '' for none.
// A step with no `facts` key at all, run for a ticket, gets the common three (status, alarms, its own ticket with its runs): no
// runbook names facts today, so without this no review or check on a Railway cell was ever given any. `facts: []` asks for none.
export function factsText(names, ctx) {
  const list = names === undefined && ctx?.ticket && NAME.test(ctx.ticket) ? ['status', 'alarms', `ticket:${ctx.ticket}`] : [names ?? []].flat();
  if (!list.length) return '';
  const { text } = readFacts(list, ctx);
  return `\nBoard facts the engine read for this step (read only, as of now; this machine cannot reach the engine, so ask for no other):\n${text}\n`;
}
