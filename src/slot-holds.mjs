// `outcome-factory slots holds`: each ticket a mark keeps off a machine, with the kind and the full reason, so a person can judge each one.
// It reads and changes nothing: the database is opened read only, since open() (src/db.mjs) may write, and counting the cells
// (src/place.mjs) may lift a mark.
import { DatabaseSync } from 'node:sqlite';
import { HERE, NOCELL } from '../adapters/agent/remote.mjs';
import { HEREMETA } from '../adapters/agent/here.mjs';

const OFF = { [HERE]: 'every other machine', [NOCELL]: 'Railway cells' };

// One row for each mark: { ticket, stage, title, off, kind, step, since, reason }. kind, step and since are null on a mark that an old
// version wrote with its reason only. stage is null when the board has no such ticket.
export function slotHolds(path) {
  const raw = new DatabaseSync(path, { readOnly: true });
  try {
    const value = raw.prepare('SELECT value FROM intake WHERE name=?'), ticket = raw.prepare('SELECT stage, title FROM tickets WHERE id=?');
    const marks = raw.prepare('SELECT name, value FROM intake WHERE substr(name, 1, ?)=? ORDER BY name');
    return Object.keys(OFF).flatMap(prefix => marks.all(prefix.length, prefix).map(m => {
      const id = m.name.slice(prefix.length), t = ticket.get(id);
      let meta = null; if (prefix === HERE) try { meta = JSON.parse(value.get(`${HEREMETA}${id}`)?.value ?? 'null'); } catch {}
      return { ticket: id, stage: t?.stage ?? null, title: t?.title ?? null, off: OFF[prefix], kind: meta?.kind ?? null, step: meta?.step ?? null, since: Number.isFinite(meta?.at) ? new Date(meta.at).toISOString() : null, reason: m.value };
    }));
  } finally { raw.close(); }
}

export const slotHoldsText = rows => [...rows.map(r => `${r.ticket}  ${r.stage ?? 'not on the board'}  kept off ${r.off}  kind: ${r.kind ?? 'none on record'}  step: ${r.step ?? 'none on record'}  since: ${r.since ?? 'not on record'}\n  ${r.reason.replace(/\s+/g, ' ').trim()}`),
  `${rows.length} held ${rows.length === 1 ? 'ticket' : 'tickets'}`].join('\n');
