// Shadow mode: a cutover tool. Compare the order an old worker starts tickets in with the order this engine
// would pick, ticket by ticket, with the reason on each side. Neither side acts on the other.
// A lane marked "shadow": true gets no slots: the engine only records the order it would use, over time.
import { plan, borrowedRanks, isReady, agedBoost } from './router.mjs';

// An order export: a JSON list of ids, or of { id, reason } objects, bare or under "order" or "queue".
export function readOrder(data) {
  const list = Array.isArray(data) ? data : data?.order ?? data?.queue;
  if (!Array.isArray(list)) throw new Error('order export: expected a list of ids, or { "order": [...] }');
  return list.map(x => (typeof x === 'object' && x !== null
    ? { id: String(x.id), reason: x.reason ?? x.why ?? null }
    : { id: String(x), reason: null }));
}

// The full order the engine would start the ready tickets in, past every lane max.
// key holds the sort keys (lane rank, borrowed and aged rank, work held up): equal keys are a tie, broken only by id.
export function engineOrder(db, lanes, { lanes: only } = {}) {
  const open = lanes.map(l => ({ ...l, max: Number.MAX_SAFE_INTEGER, outcomeMax: undefined }));
  const byLane = Object.fromEntries(lanes.map(l => [l.id, l]));
  const ready = db.tickets().filter(t => isReady(db, t));
  const lifted = borrowedRanks(db, ready, lanes);
  const rankOf = Object.fromEntries(lanes.map(l => [l.id, l.rank]));
  return plan(db, open, Number.MAX_SAFE_INTEGER)
    .filter(p => !only || only.includes(p.lane))
    .map(p => {
      const aged = agedBoost(db, byLane[p.lane], p.ticket);
      const up = { ...lifted[p.ticket.id], rank: lifted[p.ticket.id].rank + aged };
      const laneRank = Math.max(rankOf[p.lane], up.laneRank);
      const reason = [`lane ${p.lane} (rank ${laneRank}${laneRank > rankOf[p.lane] ? ', borrowed' : ''})`,
        `rank ${up.rank}${up.rank - aged > (p.ticket.rank ?? 0) ? ' (borrowed)' : ''}${aged ? ` (aged +${aged})` : ''}`, `holds ${up.holds}`].join(', ');
      return { id: p.ticket.id, lane: p.lane, key: `${laneRank}|${up.rank}|${up.holds}`, reason };
    });
}

// Kendall tau between an old order (ids) and the engine's tie groups (lists of ids, in order).
// Only tickets on both sides count. A pair the engine ties counts as agreeing.
export function kendallTau(oldIds, groups) {
  const g = {};
  groups.forEach((grp, i) => grp.forEach(id => { g[id] = i; }));
  const ids = oldIds.filter(id => id in g);
  if (ids.length < 2) return null;
  let agree = 0, disagree = 0;
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++)
    g[ids[i]] <= g[ids[j]] ? agree++ : disagree++;
  return (agree - disagree) / (agree + disagree);
}

const asEngine = list => list.map(x => (typeof x === 'string' ? { id: x, key: `id:${x}`, reason: null } : x));
const asOld = list => (list.length && typeof list[0] === 'string' ? readOrder(list) : list);

// Ticket-by-ticket compare. k sets the top-k overlap. Tie-aware: a ticket agrees when its old place
// falls anywhere inside its tie group on the engine side (both sides cut to the tickets they share).
export function compare(oldOrder, newOrder, opts = {}) {
  const k = typeof opts === 'number' ? opts : opts.k ?? 10;
  const old = asOld(oldOrder), eng = asEngine(newOrder);
  const oldIds = old.map(x => x.id), engIds = eng.map(x => x.id);
  const inOld = new Set(oldIds), inEng = new Set(engIds);
  const oldCommon = oldIds.filter(id => inEng.has(id));
  const engCommon = eng.filter(x => inOld.has(x.id));
  const span = {};
  engCommon.forEach((x, i) => { span[x.key] ??= [i, i]; span[x.key][1] = i; });
  const keyOf = Object.fromEntries(eng.map(x => [x.id, x.key]));
  const groups = [];
  for (const x of engCommon) (groups.at(-1)?.key === x.key ? groups.at(-1).ids : (groups.push({ key: x.key, ids: [] }), groups.at(-1).ids)).push(x.id);
  const oldPos = Object.fromEntries(oldCommon.map((id, i) => [id, i]));
  const engPos = Object.fromEntries(engCommon.map((x, i) => [x.id, i]));
  const agrees = id => id in oldPos && oldPos[id] >= span[keyOf[id]][0] && oldPos[id] <= span[keyOf[id]][1];
  const byId = Object.fromEntries(old.map(x => [x.id, x]));
  const engBy = Object.fromEntries(eng.map(x => [x.id, x]));
  const rows = [...oldIds, ...engIds.filter(id => !inOld.has(id))].map(id => ({
    id, old: inOld.has(id) ? oldIds.indexOf(id) + 1 : null, new: inEng.has(id) ? engIds.indexOf(id) + 1 : null,
    agree: agrees(id), old_reason: byId[id]?.reason ?? null, new_reason: engBy[id]?.reason ?? null,
  }));
  // Engine top k, widened to the whole tie group at the cut.
  const topEng = new Set(engIds.slice(0, k));
  const cutKey = eng[Math.min(k, eng.length) - 1]?.key;
  const topTied = new Set([...topEng, ...eng.filter(x => x.key === cutKey).map(x => x.id)]);
  const topOld = oldIds.slice(0, k);
  const overlap = Math.min(topOld.filter(id => topTied.has(id)).length, k);
  return {
    k, shared: oldCommon.length, agree: overlap,
    first_match: oldIds.length > 0 && eng.length > 0 && keyOf[oldIds[0]] === eng[0].key,
    positions_agree: oldCommon.filter(agrees).length,
    strict_positions_agree: oldCommon.filter(id => oldPos[id] === engPos[id]).length,
    tau: kendallTau(oldCommon, groups.map(g => g.ids)),
    tau_strict: kendallTau(oldCommon, engCommon.map(x => [x.id])),
    topk: { k: Math.min(k, topOld.length), overlap, strict: topOld.filter(id => topEng.has(id)).length },
    only_old: oldIds.filter(id => !inEng.has(id)), only_new: engIds.filter(id => !inOld.has(id)),
    rows,
  };
}

// A shadow lane gets no slot in the controller; its tickets stay in it, so no other lane takes them.
export const shadowLanes = lanes => lanes.filter(l => l.shadow).map(l => l.id);
export const controlLanes = lanes => lanes.map(l => (l.shadow ? { ...l, min: 0, max: 0 } : l));

const DDL = `CREATE TABLE IF NOT EXISTS shadow_snapshots (id TEXT PRIMARY KEY, at INTEGER NOT NULL, lanes TEXT NOT NULL, ord TEXT NOT NULL)`;
let seq = 0;

// Record the engine order of the shadow lanes now (every lane when none is marked shadow).
export function recordSnapshot(db, lanes) {
  db.raw.exec(DDL);
  const only = shadowLanes(lanes);
  const order = engineOrder(db, lanes, only.length ? { lanes: only } : {});
  const at = db.now();
  db.raw.prepare('INSERT OR IGNORE INTO shadow_snapshots (id, at, lanes, ord) VALUES (?,?,?,?)')
    .run(`${at}-${process.pid}-${++seq}`, at, JSON.stringify(only), JSON.stringify(order));
  return order;
}

export function snapshots(db, since = 0) {
  db.raw.exec(DDL);
  return db.raw.prepare('SELECT * FROM shadow_snapshots WHERE at >= ? ORDER BY at, id').all(since)
    .map(r => ({ id: r.id, at: r.at, lanes: JSON.parse(r.lanes), order: JSON.parse(r.ord) }));
}

// An ISO time, or a span back from now: 30m, 24h, 7d.
export function parseSince(text, now = Date.now()) {
  const m = /^(\d+)([mhd])$/.exec(text ?? '');
  if (m) return now - Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
  const t = Date.parse(text);
  if (Number.isNaN(t)) throw new Error(`since: expected an ISO time or a span like 24h or 7d, got ${text}`);
  return t;
}

const cell = v => (v === null || v === undefined || v === '' ? '-' : String(v).replaceAll('|', '\\|').replaceAll('\n', ' '));
const fmt = n => (n === null ? '-' : n.toFixed(3));

// A markdown report: the newest snapshot since a time against the old order, then each snapshot's figures.
export function report(db, oldOrder, { since = 0, k = 10 } = {}) {
  const snaps = snapshots(db, since);
  if (!snaps.length) throw new Error(`no shadow snapshot since ${new Date(since).toISOString()}: run "shadow record" or tick with a shadow lane`);
  const last = snaps.at(-1);
  const c = compare(oldOrder, last.order, { k });
  const out = [
    '# Shadow report', '',
    `Newest snapshot ${new Date(last.at).toISOString()}, lanes ${last.lanes.join(', ') || 'all'}. ${snaps.length} snapshot(s) since ${new Date(since).toISOString()}.`,
    'Tickets that tie on the engine sort keys (lane rank, borrowed rank, work held up) agree in any order.', '',
    '| Figure | Value |', '| --- | --- |',
    `| Old order | ${oldOrder.length} tickets |`, `| Engine order | ${last.order.length} tickets |`, `| Shared | ${c.shared} |`,
    `| First pick | ${c.first_match ? 'agree' : 'differ'} |`,
    `| Positions agree (tie-aware) | ${c.positions_agree} of ${c.shared} |`,
    `| Positions agree (strict) | ${c.strict_positions_agree} of ${c.shared} |`,
    `| Kendall tau (tie-aware) | ${fmt(c.tau)} |`, `| Kendall tau (strict) | ${fmt(c.tau_strict)} |`,
    `| Top-${k} overlap | ${c.topk.overlap} of ${c.topk.k} |`,
    `| Only in old order | ${c.only_old.length} |`, `| Only in engine order | ${c.only_new.length} |`, '',
    '## Per ticket', '',
    '| Ticket | Old | Engine | Agree | Old reason | Engine reason |', '| --- | --- | --- | --- | --- | --- |',
    ...c.rows.map(r => `| ${cell(r.id)} | ${cell(r.old)} | ${cell(r.new)} | ${r.agree ? 'yes' : 'no'} | ${cell(r.old_reason)} | ${cell(r.new_reason)} |`), '',
    '## History', '',
    '| Snapshot | Engine tickets | First pick | Positions agree | Kendall tau | Top-k overlap |', '| --- | --- | --- | --- | --- | --- |',
    ...snaps.map(s => {
      const h = compare(oldOrder, s.order, { k });
      return `| ${new Date(s.at).toISOString()} | ${s.order.length} | ${h.first_match ? 'agree' : 'differ'} | ${h.positions_agree} of ${h.shared} | ${fmt(h.tau)} | ${h.topk.overlap} of ${h.topk.k} |`;
    }), '',
  ];
  return out.join('\n');
}
