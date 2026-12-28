// The hosts a run may work on, named once: this machine, the other machine and the Railway cells. Each entry gives its machine name
// (src/sheets.mjs), the key of its cells in src/place.mjs `cells`, the place its needs are read against (src/needs.mjs PLACES) and
// how many of its slots are free. The free-slot count loops over this list, so a new kind of host is one new entry here.
import { ENGINE, OTHER, RAILWAY } from '../src/sheets.mjs';

// ctx: { remote (the remoteSlots setting), total (the machine total), used (the runs on each host's cells), caps (the slots heat
// leaves each host), limit(key, n) (the owner's limit over n), freeCells() (the Railway cells that are up and hold no run) }.
export const HOSTS = [
  { name: ENGINE, key: 'local', place: 'here', slots: c => Math.min(Math.max(0, c.total - c.remote.slots), c.caps["local"] ?? Infinity) - c.used["local"].length },
  { name: OTHER, key: 'remote', place: 'other', slots: c => Math.min(c.limit('remote', c.remote.slots), c.caps.remote ?? Infinity) - c.used.remote.length },
  { name: RAILWAY, key: 'burst', place: 'cells', slots: c => c.freeCells().length },
];

// The free slots of each host now: { <key>: n }.
export const freeSlots = ctx => Object.fromEntries(HOSTS.map(h => [h.key, h.slots(ctx)]));
