// The items a run made on a live app (the `ownItem` of an app in the settings, src/write-block.mjs). The engine keeps the id of each one in its
// own file, so it removes only what it made and never an item of the owner. A run's end removes its items; the next run removes those of a
// run that died. `send(entry)` does the removal (the keeper sends it through the signed-in browser) and answers an HTTP status.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { ownPath } from './write-block.mjs';

export class OwnItems {
  // file: where the ids are kept; null keeps them in memory only.
  constructor({ file = null } = {}) {
    this.file = file;
    this.items = [];
    if (file) { try { const v = JSON.parse(readFileSync(file, 'utf8')); if (Array.isArray(v)) this.items = v; } catch {} }
  }
  save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.items), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
  // What a run made of one app: { made, id }. A run makes one item for each app.
  of(runId, app) { const e = this.items.find(i => i.runId === runId && i.app === app); return e ? { made: true, id: e.id } : { made: false, id: null }; }
  // entry: { runId, app, id, address, remove: { method, path } }. A second record of the same run and app is ignored.
  record(entry) {
    if (!entry?.runId || !entry.app || entry.id == null || this.of(entry.runId, entry.app).made) return false;
    this.items.push({ runId: entry.runId, app: entry.app, id: String(entry.id), address: entry.address ?? null, remove: entry.remove ?? null });
    this.save();
    return true;
  }
  // Removes the items of the runs `only` names (a run's end), or of every run not in `running` (the next run after one that died).
  // An item that is gone already (404 or 410) counts as removed. A failed removal stays kept for the next time. Returns { removed, left }.
  async sweep(send, { only = null, running = [] } = {}) {
    const alive = new Set(running);
    let removed = 0;
    for (const e of [...this.items]) {
      if (only ? !only.includes(e.runId) : alive.has(e.runId)) continue;
      const path = e.remove ? ownPath(e.remove.path, e.id) : null;
      let status = null;
      if (path) { try { status = await send({ ...e, method: String(e.remove.method).toUpperCase(), path }); } catch { status = null; } }
      if (path && !((status >= 200 && status < 300) || status === 404 || status === 410)) continue;
      this.items = this.items.filter(i => i !== e);
      removed++;
    }
    if (removed) this.save();
    return { removed, left: this.items.length };
  }
}
