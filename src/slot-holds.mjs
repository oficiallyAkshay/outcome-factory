// `outcome-factory slots holds`: each ticket with a need a step gave (src/needs.mjs), with its
// full reason, so a person can judge each one. It changes nothing: the database is opened read only, since open() (src/db.mjs) may
// write, and counting the cells (src/place.mjs) may drop a hold. Only `--release <text>` lets holds go (releaseHolds).
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { NEED } from './needs.mjs';

// One row for each: { ticket, repo, stage, title, need, step, since, reason, key, value }. repo: the ticket's repository, a field of its
// own and never what is missing. key and value: the stored row, as it is. need: the names. step and since are
// null when no version wrote them; stage is null when the board has no such ticket.
const KINDS = {
  [NEED]: (value, r = JSON.parse(value)) => ({ need: r.needs.join(', '), meta: r, reason: r.why }),
};
export function slotHolds(path) {
  const raw = new DatabaseSync(path, { readOnly: true });
  try {
    const ticket = raw.prepare('SELECT stage, title, repo FROM tickets WHERE id=?');
    const rows = raw.prepare('SELECT name, value FROM intake WHERE substr(name, 1, ?)=? ORDER BY name');
    return Object.entries(KINDS).flatMap(([prefix, read]) => rows.all(prefix.length, prefix).map(m => {
      const id = m.name.slice(prefix.length), t = ticket.get(id);
      const { need, meta, reason } = read(m.value);
      return { ticket: id, repo: t?.repo ?? null, stage: t?.stage ?? null, title: t?.title ?? null, need, step: meta?.step ?? null, since: Number.isFinite(meta?.at) ? new Date(meta.at).toISOString() : null, reason, key: m.name, value: m.value };
    }));
  } finally { raw.close(); }
}

export const slotHoldsText = rows => [...rows.map(r => `${r.ticket}  ${r.stage ?? 'not on the board'}  repository: ${r.repo ?? 'none'}  need: ${r.need}  step: ${r.step ?? 'not on record'}  since: ${r.since ?? 'not on record'}\n  ${r.reason.replace(/\s+/g, ' ').trim()}`),
  `${rows.length} held ${rows.length === 1 ? 'ticket' : 'tickets'}`].join('\n');

// `slots holds --release <text>`: lets go of each hold whose reason holds the text, exactly as written. The rows are saved to `file`
// first, whole, so each can be put back; with no such hold no file is written. A row that changed since it was read stays.
// Returns { released, file }: the rows let go, and the file (null for none).
export function releaseHolds(db, rows, text, file) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('--release needs the text that the reason of each hold to release has');
  const mine = rows.filter(r => r.reason.includes(text));
  if (!mine.length) return { released: [], file: null };
  writeFileSync(file, `${JSON.stringify(mine, null, 1)}\n`, { mode: 0o600, flag: 'wx' });
  return { file, released: db.tx(() => mine.filter(r => {
    if (db.kv(r.key) !== r.value) return false;
    db.kvDelete(r.key);
    return true;
  })) };
}
