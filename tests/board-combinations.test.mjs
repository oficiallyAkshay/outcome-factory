// Every board state, every path that files, places, starts, blocks or closes a ticket. Each path must judge a ticket the way the
// one board test (src/board-facts.mjs) does, write nothing when it refuses, say why, file a repeat once, and never leave an open ticket
// that never runs without its reason. A later change that breaks one combination is caught here, not by a person in a live filing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileChild } from '../src/child.mjs';
import { picksHolder } from '../src/filing.mjs';
import { explainer, board } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { ended, isGate, isOpenOutcome, hasReview, holdsAsBlocker, childRefusal } from '../src/board-facts.mjs';

const LINES = '## Done when\n\n- First line\n      It is done.\n- Second line\n      It is done too.\n';
const STREAMS = ['live', 'off', 'missing'];
// Missing: the board has work streams, but none is s (a board with only the catch-all places nothing, so everything runs there).
const lanesFor = mode => [mode === 'missing' ? { id: 'other', slots: 1 } : { id: 's', slots: 1, mode }, { id: 'rest', catchAll: true, slots: 1 }];

// The ticket a path aims at is X. Each state is a board around it; O is the open outcome of work stream s that holds the rest.
const outcome = (db, id, o = {}) => db.upsertTicket({ id, source: 't', title: `Outcome ${id}`, body: `Goal.\n\n${LINES}`, job: 'review', intent: 'open', labels: ['stream:s', 'repo:r'], repo: 'r', ...o });
const work = (db, id, parent, o = {}) => db.upsertTicket({ id, source: 't', title: `Work ${id}`, body: 'Do it.', job: 'build', intent: 'open', parent, repo: 'r', line: 1, ...o });
const failed = (db, id) => { db.startRun({ id: `${id}#1`, ticket: id, job: db.ticket(id).job }); db.moveRun(`${id}#1`, ['running'], 'failed'); db.refreshStage(id); };
const served = db => { work(db, 'W1', 'O'); work(db, 'W2', 'O', { line: 2 }); };

export const STATES = {
  'open outcome': db => { outcome(db, 'X'); work(db, 'X1', 'X'); work(db, 'X2', 'X', { line: 2 }); },
  'open outcome, every child done': db => { outcome(db, 'X'); work(db, 'X1', 'X', { intent: 'closed' }); work(db, 'X2', 'X', { line: 2, intent: 'closed' }); },
  'done outcome': db => { outcome(db, 'X', { intent: 'closed' }); work(db, 'X1', 'X', { intent: 'closed' }); },
  'cancelled outcome': db => { outcome(db, 'X', { intent: 'cancelled' }); },
  'parked outcome': db => { outcome(db, 'X', { intent: 'held' }); work(db, 'X1', 'X'); },
  'failed outcome': db => { outcome(db, 'X'); work(db, 'X1', 'X'); failed(db, 'X'); },
  'closed outcome with an open child': db => { outcome(db, 'X', { intent: 'closed' }); work(db, 'X1', 'X'); },
  'nested outcome': db => { outcome(db, 'O'); served(db); outcome(db, 'X', { parent: 'O', labels: ['repo:r'] }); work(db, 'X1', 'X'); work(db, 'X2', 'X', { line: 2 }); },
  'outcome over two repositories': db => { outcome(db, 'X', { repo: null, labels: ['stream:s', 'repo:r', 'repo:q'] }); work(db, 'X1', 'X'); work(db, 'X2', 'X', { line: 2, repo: 'q' }); },
  'outcome with no head': db => { outcome(db, 'O'); served(db); work(db, 'P1', null, { outcome: 'X', labels: ['stream:s'] }); },
  'gate': db => { outcome(db, 'O'); served(db); db.upsertTicket({ id: 'X', source: 't', title: 'Fix or skip: x', kind: 'gate', parent: 'O', intent: 'open' }); },
  'open work': db => { outcome(db, 'O'); served(db); work(db, 'X', 'O'); },
  'work in progress': db => { outcome(db, 'O'); served(db); work(db, 'X', 'O'); db.startRun({ id: 'X#1', ticket: 'X', job: 'build' }); },
  'done work': db => { outcome(db, 'O'); served(db); work(db, 'X', 'O', { intent: 'closed' }); },
  'cancelled work': db => { outcome(db, 'O'); served(db); work(db, 'X', 'O', { intent: 'cancelled' }); },
  'parked work': db => { outcome(db, 'O'); served(db); work(db, 'X', 'O', { intent: 'held' }); },
  'failed work': db => { outcome(db, 'O'); served(db); work(db, 'X', 'O'); failed(db, 'X'); },
  'work with an open child': db => { outcome(db, 'O'); served(db); work(db, 'X', 'O'); work(db, 'X1', 'X'); },
  'closed work with an open child': db => { outcome(db, 'O'); served(db); work(db, 'X', 'O', { intent: 'closed' }); work(db, 'X1', 'X'); },
  'closed work at the top with an open child': db => { work(db, 'X', null, { intent: 'closed', labels: ['stream:s'], line: null }); work(db, 'X1', 'X'); },
  'blocker in another outcome': db => { outcome(db, 'O'); served(db); outcome(db, 'O2', { labels: ['repo:r'] }); work(db, 'X', 'O2'); work(db, 'X2', 'O2', { line: 2 }); },
  'no ticket': () => {},
};

const auth = { authorization: 'Bearer made-up', 'content-type': 'application/json' };
async function world(state, mode) {
  let t = 1_000_000; const db = open(':memory:', { now: () => (t += 10) });
  STATES[state](db);
  const tracker = local({ db });
  const lanes = lanesFor(mode);
  const srv = createApi(db, { tracker, lanes, repos: { r: {}, q: {} }, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const send = async p => { const r = await fetch(`${base}/api/filing`, { method: 'POST', headers: auth, body: JSON.stringify(p) }); return { ...(await r.json()), http: r.status }; };
  return { db, tracker, lanes, srv, send };
}
const plan = (key, o = {}) => ({ key, outcome: { title: `Parent: plan ${key}`, goal: 'A goal.', lines: ['Line one\nIt is one.', 'Line two\nIt is two.'], reasons: [{ line: 1, reason: 'A test shows it.' }, { line: 2, reason: 'A test shows it too.' }], ...o.outcome },
  tickets: [{ key: 'a', title: 'Do a', body: 'Do a.', done: ['a is done'], repo: 'r', line: 1, ...o.a }, { key: 'b', title: 'Do b', body: 'Do b.', done: ['b is done'], repo: 'r', line: 2 }],
  ...(o.fates ? { fates: o.fates } : {}), ...(o.into ? { into: o.into } : {}) });
const names = (faults, id) => faults.filter(f => f.ticket === id || String(f.text).includes(id));

const combos = Object.keys(STATES).flatMap(s => STREAMS.map(m => [s, m]));

test('every board state, every filing, placing and starting path: each judges X by the one board test', async () => {
  for (const [state, mode] of combos) {
    const at = `${state}, stream ${mode}`;
    const { db, tracker, lanes, srv, send } = await world(state, mode);
    try {
      const X = db.ticket('X');
      const count = () => db.tickets().length;

      // The filing door, into X: only an open outcome takes the plan.
      let n = count(), r = await send(plan('into', { into: 'X' }));
      const intoRefused = names(r.faults ?? [], 'X').some(f => /no open outcome/.test(f.text));
      assert.equal(intoRefused, !isOpenOutcome(db, X), `${at}: into X refused ${intoRefused}`);
      if (r.status === 'refused') assert.equal(count(), n, `${at}: a refused plan into X writes nothing`);

      // The filing door, a new outcome under X: X must be an open ticket and no question.
      n = count(); r = await send(plan('under', { outcome: { parent: 'X' } }));
      const parentRefused = (r.faults ?? []).some(f => f.rule === 'plan' && /the parent X/.test(f.text));
      assert.equal(parentRefused, !X || ended(X) || isGate(X), `${at}: parent X refused ${parentRefused}`);
      if (parentRefused) assert.equal(count(), n, `${at}: a refused parent writes nothing`);
      assert.notEqual(r.status, 'partial', `${at}: a plan under X is refused by the check or filed whole, never cut part way: ${r.receipt?.error}`);

      // The filing door, a plan ticket that waits on X: X must still hold it.
      r = await send(plan('waits', { a: { blockers: ['X'] } }));
      const blockerRefused = (r.faults ?? []).some(f => f.rule === 'blocker' && /waits on X, which is/.test(f.text));
      assert.equal(blockerRefused, !holdsAsBlocker(X), `${at}: blocker X refused ${blockerRefused}`);

      // The filing door, a fate for X: only an open outcome takes one.
      r = await send(plan('fate', { outcome: { stream: 's' }, fates: [{ outcome: 'X', fate: 'keep' }] }));
      const fateRefused = (r.faults ?? []).some(f => f.rule === 'fate' && f.text === 'X is no open outcome');
      assert.equal(fateRefused, !isOpenOutcome(db, X), `${at}: fate of X refused ${fateRefused}`);

      // The work stream list: a plan in stream s with no fates keeps X by default and lists that fate in the receipt when X is an
      // open outcome placed in s, never refuses for it, and names the open child of a closed X placed there in a note.
      if (mode !== 'missing') {
        const B = board(db, layoutOf(lanes), db.tickets());
        const placed = [...B.place.values()].some(p => p.id === 'X' && p.lane === 's');
        const openX = placed && isOpenOutcome(db, X);
        r = await send(plan('stream', { outcome: { stream: 's' } }));
        const asked = (r.faults ?? []).some(f => f.rule === 'fate' && /^X is an open outcome of work stream s/.test(f.text));
        assert.equal(asked, false, `${at}: no fate asked for X`);
        const kept = (r.receipt?.rows ?? []).some(x => x.row === 'fate' && x.outcome === 'X' && x.fate === 'keep' && x.defaulted);
        assert.equal(kept, openX, `${at}: X kept by default in the receipt ${kept}: ${JSON.stringify(r.faults ?? r.receipt?.error)}`);
        const openKid = placed && X && ended(X) && db.children('X').some(c => !isGate(c) && !ended(c));
        assert.equal((r.notes ?? []).some(x => /is open under X, which is closed/.test(x.text)), !!openKid, `${at}: note on the open child of a closed X`);
      }

      // The ticket door (fileChild, used by picks, fixes, workflows and the chat): a child under X, refused with the reason and no
      // write, or filed once however often it is sent.
      n = count();
      const no = childRefusal(db, 'X');
      const spec = () => ({ key: 'k-child', title: 'A child of X', body: 'b', repo: 'r', job: 'build' });
      if (no) {
        await assert.rejects(fileChild(db, { tracker, repos: ['r', 'q'] }, 'X', spec()), e => e.kind === 'refused' && e.message.includes(no) && /X is/.test(e.faults[0].text), `${at}: fileChild refusal`);
        assert.equal(count(), n, `${at}: a refused child writes nothing`);
      } else if (X) {
        const a = await fileChild(db, { tracker, repos: ['r', 'q'] }, 'X', spec()).catch(e => e);
        if (!(a instanceof Error)) {
          assert.equal(await fileChild(db, { tracker, repos: ['r', 'q'] }, 'X', spec()), a, `${at}: the same child files once`);
          assert.equal(count(), n + 1, `${at}: one child written`);
        } else assert.ok(a.kind === 'refused' && a.message.length > 20, `${at}: a child refused with a reason: ${a.message}`);
      }
      // A gate goes anywhere; a question is never refused a place.
      if (X) assert.equal(childRefusal(db, 'X', { kind: 'gate' }), null);

      // The picks of an audit X holds: an open outcome with a review takes them, a done one opens again, else the nearest open one above.
      const h = picksHolder(db, 'X');
      if (h.refused) assert.match(h.refused, /X, which holds the audit, .+, and no open outcome is above it/, `${at}: picks refusal says why`);
      else {
        const took = db.ticket(h.id);
        assert.ok(hasReview(took), `${at}: picks go to an outcome with a review, not ${h.id}`);
        assert.ok(!ended(took) || (h.reopen && took.stage === 'done'), `${at}: picks go to an open outcome, or a done one that opens again`);
      }

      // The router and the card's reason: every ticket gets a reason, and one that never runs says why.
      const why = explainer(db, layoutOf(lanes));
      for (const t of db.tickets()) {
        const text = why(t);
        assert.ok(typeof text === 'string' && text.length > 3, `${at}: ${t.id} has a reason`);
        if (!ended(t) && !isGate(t) && t.stage !== 'running' && mode !== 'live' && t.repo !== 'q' && /^(starts next|\d+\w\w in)/.test(text))
          assert.fail(`${at}: ${t.id} reads "${text}" in a work stream that is ${mode}`);
      }
    } finally { srv.close(); }
  }
});

test('a plan sent twice files once, in every work stream mode', async () => {
  for (const mode of STREAMS) {
    const { db, send, srv } = await world('open work', mode);
    try {
      const p = { ...plan('twice', { outcome: { stream: mode === 'missing' ? 'other' : 's' }, fates: [{ outcome: 'O', fate: 'keep' }] }), ...(mode === 'off' ? { allowOff: true } : {}) };
      const a = await send(p);
      assert.equal(a.status, 'filed', `${mode}: ${JSON.stringify(a.faults)}`);
      const n = db.tickets().length, b = await send(p);
      assert.equal(b.status, 'filed');
      assert.deepEqual(b.receipt.rows.map(x => x.id), a.receipt.rows.map(x => x.id), `${mode}: the same ids`);
      assert.equal(db.tickets().length, n, `${mode}: nothing filed twice`);
    } finally { srv.close(); }
  }
});

// The faults the combinations found, one named test each.

test('the work stream list keeps an open outcome whose children are all done, and lists it in the receipt', async () => {
  const { send, srv } = await world('open outcome, every child done', 'live');
  try {
    const r = await send(plan('stream', { outcome: { stream: 's' } }));
    assert.equal(r.status, 'filed', JSON.stringify(r.faults));
    assert.ok(r.receipt.rows.some(x => x.row === 'fate' && x.outcome === 'X' && x.fate === 'keep' && x.defaulted), JSON.stringify(r.receipt.rows));
  } finally { srv.close(); }
});

test('the work stream list names the open child of a closed outcome in a note', async () => {
  const { send, srv } = await world('closed outcome with an open child', 'live');
  try {
    const r = await send(plan('stream', { outcome: { stream: 's' } }));
    assert.ok(r.notes.some(n => n.ticket === 'X1' && /X1 is open under X, which is closed/.test(n.text)), JSON.stringify(r.notes));
  } finally { srv.close(); }
});

test('the filing door files into an open outcome only: never into a question or a work ticket', async () => {
  for (const state of ['gate', 'open work']) {
    const { db, send, srv } = await world(state, 'live');
    try {
      const n = db.tickets().length, r = await send(plan('into', { into: 'X' }));
      assert.equal(r.status, 'refused', `${state}: ${JSON.stringify(r.faults)}`);
      assert.ok(r.faults.some(f => f.ticket === 'X' && f.text === 'X is no open outcome'));
      assert.equal(db.tickets().length, n);
    } finally { srv.close(); }
  }
});

test('a failed outcome is no open outcome: it takes no plan and no fate', async () => {
  const { db, send, srv } = await world('failed outcome', 'live');
  try {
    assert.equal(db.ticket('X').stage, 'stopped');
    assert.equal((await send(plan('into', { into: 'X' }))).status, 'refused');
    const r = await send(plan('fate', { outcome: { stream: 's' }, fates: [{ outcome: 'X', fate: 'keep' }] }));
    assert.ok(r.faults.some(f => f.text === 'X is no open outcome'), JSON.stringify(r.faults));
  } finally { srv.close(); }
});

test('the filing door refuses a closed parent or a question as parent before any write, never part way', async () => {
  for (const state of ['done work', 'done outcome', 'gate']) {
    const { db, send, srv } = await world(state, 'live');
    try {
      const n = db.tickets().length, r = await send(plan('under', { outcome: { parent: 'X' } }));
      assert.equal(r.status, 'refused', `${state}: ${r.status} ${r.receipt?.error ?? ''}`);
      assert.ok(r.faults.some(f => /^the parent X is (closed|a question, not work)/.test(f.text)), JSON.stringify(r.faults));
      assert.equal(db.tickets().length, n, `${state}: nothing written`);
    } finally { srv.close(); }
  }
});

test('the ticket door refuses work under a question, with the reason', async () => {
  const { db, tracker, srv } = await world('gate', 'live');
  try {
    await assert.rejects(fileChild(db, { tracker, repos: ['r'] }, 'X', { key: 'k', title: 'Work', body: 'b', repo: 'r', job: 'build' }), /X is a question, not work/);
    assert.equal(db.children('X').length, 0);
  } finally { srv.close(); }
});
