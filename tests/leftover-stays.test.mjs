// A run is tied to this machine for its true reason only. A left-over file or long notes never tie it (adapters/agent/notes.mjs),
// the card shows the reason a run stays (src/router.mjs slotWhy), and the update frees the runs tied only for those files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { landingFault } from '../src/landing.mjs';
import { remoteOf, PLACE, STAYS, STAYWHY, REWRITE_WHY } from '../adapters/agent/remote.mjs';
import { dropLeftoverStays, dropOldConflictStays } from '../adapters/agent/cells.mjs';
import { rewriteDue } from '../src/rewrite-due.mjs';

const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['x'] }), total = 2;
const lanes = [{ id: 'm', catchAll: true, slots: total }];
const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make' }] };
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };
const T = (id, repo) => ({ id, source: 'test', title: id, job: 'build', intent: 'open', repo });
function world() {
  const db = open(':memory:', { now: () => 1e12 });
  for (const id of ['A-1', 'B-1', 'C-1', 'D-1']) {
    db.upsertTicket({ id, source: 'test', job: 'build', repo: 'r', title: id, body: '' });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', owner: 'me' }));
  }
  return db;
}
const note = (db, ticket, text) => db.addEntry({ ticket, kind: 'note', key: `stays-here:${ticket}#1:1`, body: { text: `This step runs on the engine machine: ${text}.` } });

// R-1 ran on the other machine and was sent back to rewrite its branch while H-1 holds the one local slot: it waits for a slot here.
async function sentBack() {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t }), blocks = new Map(), broke = new Set();
  const agent = { name: 'x', remoteSlots: remote, finish: async () => {}, async run({ ticket }) {
    if (ticket.id.startsWith('H')) await new Promise(ok => blocks.set(ticket.id, ok));
    return { status: 'done', result: 'ok' };
  } };
  const waits = { merged: async ({ ticket }) => {
    if (!ticket.id.startsWith('R') || broke.has(ticket.id)) return true;
    broke.add(ticket.id);
    throw landingFault({ on: 'red', pr: 7, p: { head: 'h', checks: { failing: ['scan'] } }, branch: 'b' }, { text: 'land it', failure: { log: 'spillproof ci: refused: a commit it holds' } });
  } };
  const ctl = createController(db, { lanes, slots: total, runbooks: { build }, adapters: { agent, github: { rebaseOnly: async () => true } }, code: {}, waits, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  db.upsertTicket(T('H-1', 'other'));
  db.upsertTicket(T('R-1', 'x'));
  await ctl.tick();
  assert.ok(await until(() => db.runsIn('waiting').some(r => r.ticket === 'R-1')));
  return { db, ctl, blocks, run: db.runsOf('R-1')[0].id, card: () => explainer(db, layoutOf(lanes, total, []))(db.ticket('R-1')) };
}

test('the card gives the true reason of a run that stays here, and the rewritten-branch words only for a rewritten branch', async () => {
  const w = await sentBack();
  assert.equal(w.db.kv(`${PLACE}${w.run}`), STAYS);
  assert.match(w.card(), /its branch is rewritten/, 'a rewrite is due: that is the reason');
  // The rewrite is taken; the run stays here for another cause.
  for (const e of w.db.entries('R-1', 'instruction').filter(x => x.body?.rewrites)) w.db.addEntry({ ticket: 'R-1', kind: 'instruction', key: `taken:${e.key}`, body: { given: e.key } });
  w.db.kv(`${STAYWHY}${w.run}`, 'the outbound screen stopped the saved work');
  assert.match(w.card(), /^waits for a free slot on this machine: the outbound screen stopped the saved work/);
  assert.doesNotMatch(w.card(), /rewritten/);
  w.blocks.get('H-1')?.();
  await w.ctl.settle();
});

test('once at the update, a run tied only for a left-over file or long notes is freed, and a run with a real reason stays', () => {
  const db = world();
  for (const id of ['A-1', 'B-1', 'C-1', 'D-1']) db.kv(`${PLACE}${id}#1`, STAYS);
  note(db, 'D-1', 'the saved notes are 792383 bytes (274359 compressed), over the 170339 a job there takes');
  note(db, 'A-1', 'the saved file .proof/shot.png is not text, so it cannot go to the other machine');
  note(db, 'B-1', 'the saved notes are 229893 bytes, over the 170339 a job there takes');
  note(db, 'C-1', 'the outbound screen stopped the saved work');
  assert.equal(dropLeftoverStays(db, rewriteDue), 3);
  assert.equal(db.kv(`${PLACE}D-1#1`), null);
  assert.equal(db.kv(`${PLACE}A-1#1`), null);
  assert.equal(db.kv(`${PLACE}B-1#1`), null);
  assert.equal(db.kv(`${PLACE}C-1#1`), STAYS);
  db.kv(`${PLACE}A-1#1`, STAYS);
  assert.equal(dropLeftoverStays(db, rewriteDue), 0, 'it runs once');
  assert.equal(db.kv(`${PLACE}A-1#1`), STAYS);
});

test('once at the update, a run kept here for an old rebase text of a conflict is freed, and a run with a real rewrite stays', () => {
  const db = world();
  for (const id of ['A-1', 'B-1', 'C-1']) { db.kv(`${PLACE}${id}#1`, STAYS); db.kv(`${STAYWHY}${id}#1`, REWRITE_WHY); }
  const old = { text: 'Fetch origin, rebase this branch on origin/main', rewrites: true, conflict: true };
  db.addEntry({ ticket: 'A-1', kind: 'instruction', key: 'redo:A-1#1:merged:1', body: old });
  db.addEntry({ ticket: 'B-1', kind: 'instruction', key: 'redo:B-1#1:merged:1', body: { text: 'Squash to one commit', rewrites: true } });
  assert.equal(dropOldConflictStays(db, rewriteDue), 2, 'A-1 (old conflict text) and C-1 (no instruction left) are freed');
  assert.equal(db.kv(`${PLACE}A-1#1`), null);
  assert.equal(db.kv(`${PLACE}C-1#1`), null);
  assert.equal(db.kv(`${PLACE}B-1#1`), STAYS);
  db.kv(`${PLACE}A-1#1`, STAYS);
  assert.equal(dropOldConflictStays(db, rewriteDue), 0, 'it runs once');
});
