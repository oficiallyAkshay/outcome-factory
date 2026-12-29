// The hosts a run may work on, named once: this machine, the other machine and the Railway cells. Each entry gives its machine name
// (src/sheets.mjs), the key of its cells in src/place.mjs `cells`, the place its needs are read against (src/needs.mjs PLACES) and
// how many of its slots are free. The free-slot count loops over this list, so a new kind of host is one new entry here.
import { ENGINE, OTHER, RAILWAY } from '../src/sheets.mjs';
import { PLACE, FULL_SEC } from './agent/remote.mjs';
import { cellName } from '../src/sheets.mjs';
import { clock } from '../src/time.mjs';

// ctx: { remote (the remoteSlots setting), total (the machine total), used (the runs on each host's cells), caps (the slots heat
// leaves each host), limit(key, n) (the owner's limit over n), freeCells() (the Railway cells that are up and hold no run) }.
// Besides name, key, place and slots, each entry says:
//   order    its rank when a run looks for a place (the lowest is tried first);
//   home     true for this machine: a run there holds no place mark and takes a local slot;
//   away     true when the run works on another machine (it holds a place mark);
//   far      true for a machine with slots of its own that waiting runs queue for;
//   cells    true when its places are cells that one run takes each;
//   has(p)   whether the place mark `p` of a run is one this host holds (the mark is null for a run here);
//   mark(db, run, api) the run takes its place on this host: writes the mark, false when nothing is free;
//   release(db, run)  the run leaves its place: the mark goes;
//   word     how a person names it in a sentence;  count  the name of its slot count (src/slot-counts.mjs);
//   limited  true when the owner may set a limit on its cells (a key of the `cells:limit:` rows);  mac  true for a Mac;
//   names(slot, known)  whether a slot row of a run names this host (`known`: the machine names the engine knows);
//   view(v)  its slot rows in a cell view;  down(v, now)  the reason it takes no new run now, or null.
// A cell's place mark names its cell: the one owner of the mark's prefix. cellIdOf(mark) is the cell id, or null when the mark is no cell's.
const CELL_MARK = 'burst:';
export const cellIdOf = mark => { const m = String(mark ?? ''); return m.startsWith(CELL_MARK) ? m.slice(CELL_MARK.length) : null; };
export const cellMark = id => `${CELL_MARK}${id}`;
const leave = (db, run) => db.kvDelete(`${PLACE}${run}`);
export const HOSTS = [
  { name: ENGINE, key: 'local', place: 'here', order: 2, home: true, away: false, mac: true, word: 'this machine', count: 'this-mac', names: p => p === 'local' || p === 'here', view: v => v.local ?? [], has: p => p == null, mark: () => true, release: leave, slots: c => Math.min(Math.max(0, c.total - c.remote.slots), c.caps["local"] ?? Infinity) - c.used["local"].length },
  { name: OTHER, key: 'remote', place: 'other', order: 1, away: true, far: true, mac: true, word: 'the other machine', count: 'production-mac', limited: true, names: p => p === 'remote', view: v => v.remote ?? [], down: (v, now) => (Number(v.remoteDownUntil) > now && v.remoteFull ? { code: 'machine-down', why: `Full: ${v.remoteFull}. Tries again in ${FULL_SEC} seconds.` } : Number(v.remoteDownUntil) > now ? { code: 'machine-down', why: `the other machine takes no new run until ${clock(v.remoteDownUntil, { day: true, now })}${v.remoteDownReason ? `: ${v.remoteDownReason}` : ''}` } : v.remoteHeldFor ? { code: 'over-load', why: 'the other machine is over its load guard, so no new run goes there' } : null), has: p => p != null && cellIdOf(p) === null, mark: (db, run) => { db.kv(`${PLACE}${run}`, 'remote'); return true; }, release: leave, slots: c => Math.min(c.limit('remote', c.remote.slots), c.caps.remote ?? Infinity) - c.used.remote.length },
  { name: RAILWAY, key: 'burst', place: 'cells', order: 0, away: true, cells: true, word: 'Railway', count: 'railway', limited: true, names: (p, known) => cellIdOf(p) !== null && known.has(cellName(cellIdOf(p))), view: v => (v.burstCells ?? []).filter(c => c.state === 'up').map(c => c.run), has: p => cellIdOf(p) !== null, mark: (db, run, api) => api.takeCell(db, run), free: (db, api) => !!api.freeCell(db), release: leave, slots: c => c.freeCells().length },
];

// Reads of the registry for the code that places runs: no caller names a host.
export const hostOf = key => HOSTS.find(h => h.key === key);
export const routeOrder = () => [...HOSTS].sort((a, b) => a.order - b.order).map(h => h.key);
export const kindsOf = place => HOSTS.filter(h => h.place === place).map(h => h.key);
export const isHome = key => !!hostOf(key)?.home;
export const isAway = key => !!hostOf(key)?.away;
export const isFar = key => !!hostOf(key)?.far;
export const wordOf = key => hostOf(key)?.word ?? key;
export const limitedKeys = () => HOSTS.filter(h => h.limited).map(h => h.key);
export const countOf = key => hostOf(key)?.count;
export const keyOfCount = name => HOSTS.find(h => h.count === name)?.key;
export const slotNamedBy = (slot, known) => HOSTS.some(h => h.names(String(slot).replace(/\+goes$/, ''), known));
// The host that holds a run's place mark, when it is another machine or a cell (null for a run here or a mark no host holds).
const ANY = { has: () => true };
export const keptHost = mark => (mark == null ? null : HOSTS.find(h => h.away && h.names(String(mark), ANY))?.key ?? null);
export const homeKey = () => HOSTS.find(h => h.home).key;
export const farKey = () => HOSTS.find(h => h.far)?.key ?? null;
export const cellsKey = () => HOSTS.find(h => h.cells)?.key ?? null;
// The latest entry that claims the mark wins, so a host added later is not taken over by the broad test of the far machine.
export const keyHolding = mark => [...HOSTS].reverse().find(h => h.has(mark ?? null))?.key ?? homeKey();
// The run takes its place on the host `key` (false: it had none free). A run on this machine takes no mark.
// api: what src/place.mjs gives a host that works through its own helpers ({ takeCell, freeCell }).
export const markPlace = (db, key, run, api = {}) => hostOf(key)?.mark(db, run, api) !== false;
export const releasePlace = (db, key, run) => hostOf(key)?.release(db, run);
// May a run go to `key` in a pass that already placed it: a host with its own free check says no when that check fails.
export const roomOn = (db, key, api = {}) => hostOf(key)?.free?.(db, api) ?? true;

// The free slots of each host now: { <key>: n }.
export const freeSlots = ctx => Object.fromEntries(HOSTS.map(h => [h.key, h.slots(ctx)]));
