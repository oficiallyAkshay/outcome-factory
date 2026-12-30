// A fix ticket filed into an open outcome serves the line it names (src/round-lines.mjs misplacedTickets, src/filing-door.mjs). The
// recorded rerun filing of tests/fixtures/turnstile-rerun.json is replayed through the door, and each point of the audit shape is read on it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { stampKeys } from '../src/stage.mjs';
import { unservedLines } from '../src/filing-check.mjs';
import { repeatedLines } from '../src/round-lines.mjs';
import { fileTree } from '../src/outcome-file.mjs';

const rec = JSON.parse(readFileSync(new URL('./fixtures/turnstile-rerun.json', import.meta.url), 'utf8'));
const lanes = [{ id: 'of', key: 'repo', values: ['r'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1 }];
const body = `## Done when\n\n${rec.lines.map(([t]) => `- ${t}\n      It holds.\n`).join('')}`;

async function board() {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', title: 'Turnstile Audit (Dec 28)', body: 'Round.', job: 'review', intent: 'open', labels: ['stream:of'], repo: 'r' });
  db.upsertTicket({ id: rec.outcome.id, source: 't', parent: 'T-1', title: rec.outcome.title, body: stampKeys(body), job: 'review', intent: 'open', labels: ['stream:of'], repo: 'r' });
  const tracker = local({ db });
  const srv = createApi(db, { tracker, lanes, repos: { r: {} }, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const send = async p => { const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/filing`, { method: 'POST', headers: { authorization: 'Bearer made-up', 'content-type': 'application/json' }, body: JSON.stringify(p) }); return { ...(await r.json()), http: r.status }; };
  return { db, srv, send, tracker };
}
const ticket = ([title, line], i) => ({ key: `t${i}`, title, body: 'Fix it.', done: ['It is fixed, with a test.'], repo: 'r', line });
const fixes = rerun => ({ key: `replay-${rerun.name}`, into: rec.outcome.id, tickets: rerun.tickets.map(ticket) });

test('the recorded rerun lines hold their keys', async () => {
  const { db, srv } = await board();
  try { assert.deepEqual(db.lines(rec.outcome.id).map(l => l.key), rec.lines.map(([, k]) => k)); } finally { srv.close(); }
});

test('the door refuses each ticket of the recorded rerun filings that sits on a line it does not serve, and names the line its title fits', async () => {
  const { db, srv, send } = await board();
  try {
    const before = db.tickets().length;
    const first = await send(fixes(rec.reruns[0]));
    assert.equal(first.http, 422);
    const lineFaults = f => f.faults.filter(x => x.rule === 'line');
    assert.equal(lineFaults(first).length, 5, 'every ticket of the first rerun is misplaced');
    assert.match(lineFaults(first)[0].text, /fits line 4 \("Pins and setup text agree"\), key pins-and-setup/);
    assert.match(lineFaults(first)[1].text, /fits line 2 \("Both store writers share one lock"\), key both-store-writers/);
    const second = await send(fixes(rec.reruns[1]));
    assert.equal(second.http, 422);
    assert.equal(lineFaults(second).length, 7, 'every ticket of the second rerun is misplaced');
    assert.equal(db.tickets().length, before, 'nothing is written');
    // The same tickets, each on the line it serves, pass.
    const right = rec.reruns[0].tickets.map(([t], i) => [t, [4, 2, 9, 10, 11][i]]);
    const ok = await send(fixes({ name: 'right', tickets: right }));
    assert.equal(ok.http, 200, JSON.stringify(ok.faults));
  } finally { srv.close(); }
});

test('a ticket names its line by key; a key and a number for two lines, or a key no line has, are refused', async () => {
  const { srv, send } = await board();
  try {
    const byKey = await send({ key: 'k1', into: rec.outcome.id, tickets: [{ ...ticket(['Give both store writers one lock', 2], 0), lineKey: 'both-store-writers' }] });
    assert.equal(byKey.http, 200, JSON.stringify(byKey));
    const clash = await send({ key: 'k2', into: rec.outcome.id, tickets: [{ ...ticket(['Name the alarm ticket in its text', 3], 0), lineKey: 'alarm-text-names' }] });
    assert.equal(clash.http, 422);
    assert.match(clash.faults[0].text, /names line 3 by number and line 6 by key/);
    const none = await send({ key: 'k3', into: rec.outcome.id, tickets: [{ ...ticket(['Name the alarm ticket in its text', 6], 0), lineKey: 'no-such-line' }] });
    assert.match(none.faults[0].text, /no-such-line", which no line of the outcome has/);
  } finally { srv.close(); }
});

test('a plan that adds a line to a reused outcome with no ticket on it is refused, and one that names it is filed', async () => {
  const { db, srv, tracker } = await board();
  try {
    const plan = tickets => ({ title: 'Turnstile fixes, rerun', lines: ['Counts match the log\nThe counts file and the log agree.', 'Both store writers share one lock'], reuse: rec.outcome.id, children: tickets });
    const t = (title, line) => ({ key: title, title, body: 'Fix it.', done: ['It is fixed, with a test.'], repo: 'r', line });
    const args = p => [db, { tracker }, {}, { key: 'tree', parent: 'T-1', plan: p, candidates: [rec.outcome.id] }];
    await assert.rejects(fileTree(...args(plan([t('Give both store writers one lock', 2)]))), /a line added to T-100 has no ticket: line 1 \("Counts match the log"\)/);
    await assert.rejects(fileTree(...args(plan([t('Give both store writers one lock', 1), t('Check the counts match the log', 2)]))), /sits on a line it does not serve/);
    assert.equal(db.lines(rec.outcome.id).length, 13, 'nothing is added');
    const ok = await fileTree(...args(plan([t('Check the counts match the log', 1), t('Give both store writers one lock', 2)])));
    assert.equal(ok.head, rec.outcome.id);
    assert.equal(db.lines(rec.outcome.id).length, 14);
  } finally { srv.close(); }
});

// The six points of the audit shape, read on one recorded filing: [{ point, refused }] with the reason, never a second checker.
function sixPoints(db, run, send) {
  const ranked = run.findings.filter(f => !('dropped' in f)).every((f, i) => f.rank === i + 1) && run.findings.every(f => f.rank >= 1);
  const dropped = run.findings.filter(f => 'dropped' in f);
  const lines = db.lines(rec.outcome.id).map(l => ({ line: l.line, state: l.state }));
  return { ranked, dropped, lines, unserved: unservedLines(lines, run.tickets.map(t => ({ line: t.line, intent: 'open' }))), send };
}

test('the six points of the shape on the recorded rerun: the door refuses the line point, and each other point is read', async () => {
  const { db, srv, send } = await board();
  try {
    const refused = [];
    const run = rec.reruns[0], tickets = run.tickets.map(([title, line]) => ({ title, line }));
    const sent = await send(fixes(run));
    if (sent.faults?.some(f => f.rule === 'line')) refused.push('each fix on the line it serves: a ticket sits on a line it does not serve');
    const p = sixPoints(db, { ...rec, tickets }, send);
    if (p.unserved.length) refused.push(`no line without a ticket: lines ${p.unserved.join(', ')} have none`);
    if (p.dropped.some(f => !f.dropped)) refused.push('a reason for each dropped finding: a dropped finding gives none');
    if (!p.ranked) refused.push('ranked findings');
    if (rec.questions.some(q => !q.owner)) refused.push('no question that is not the owner\'s');
    const repeats = repeatedLines(db, 'T-1', ['Both store writers share one lock'], [], 'review', []);
    if (repeats.length) refused.push('no copy of an open line: a line repeats one of the round');
    assert.deepEqual(refused, [
      'each fix on the line it serves: a ticket sits on a line it does not serve',
      'no line without a ticket: lines 1, 7, 8, 9, 10, 11, 12, 13 have none',
      'a reason for each dropped finding: a dropped finding gives none',
      'no question that is not the owner\'s',
      'no copy of an open line: a line repeats one of the round',
    ].filter(Boolean));
  } finally { srv.close(); }
});
