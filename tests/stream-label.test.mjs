// Which work stream an outcome is in is a fact on its ticket: a stream:<id> label, read by the same router path as repo: labels, for
// every stream, keyed or not. An outcome no stream holds asks which stream runs it; the answer is its label. A config of an earlier
// version that lists outcomes in a stream is moved to labels once. Filing carries the source's label.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { board, schedule } from '../src/router.mjs';
import { layoutOf, streamOf } from '../src/lanes.mjs';
import { unstick, moveStreamLists } from '../src/unstick.mjs';
import { answer } from '../src/questions.mjs';
import { loadConfig, dropStreamLists } from '../src/config.mjs';
import { fileChild } from '../src/child.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileLabels } from '../adapters/tracker/core.mjs';
import { createApi } from '../src/api.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { jira } from '../adapters/tracker/jira.mjs';
import { githubIssues } from '../adapters/tracker/github-issues.mjs';
import { fakeJira, FAKE_EMAIL } from './fixtures/fake-jira.mjs';
import { fakeGithubIssues } from './fixtures/fake-github-issues.mjs';

const LANES = [
  { id: 'app', key: 'repo', values: ['web'], slots: 1 },
  { id: 'janitor', slots: 1 }, // no key: it holds only what is labelled for it
  { id: 'rest', catchAll: true, slots: 0 },
];
const L = () => layoutOf(LANES, 2, []);
const head = (db, id, o = {}) => db.upsertTicket({ id, source: 'local', title: `Outcome ${id}`, job: 'review', intent: 'open', blockers: [], ...o });
const leaf = (db, id, parent, o = {}) => db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', parent, outcome: parent, blockers: [], repo: 'web', ...o });

test('a stream: label places an outcome in that stream, keyed or not, and beats its repo: label', () => {
  const db = open(':memory:');
  head(db, 'A', { labels: ['stream:janitor'] }); leaf(db, 'A-1', 'A');
  head(db, 'B', { repo: 'web', labels: ['stream:janitor'] }); leaf(db, 'B-1', 'B');
  head(db, 'C', { labels: ['Stream:app'] }); leaf(db, 'C-1', 'C', { repo: null });
  head(db, 'D', { labels: ['stream:nowhere'] }); leaf(db, 'D-1', 'D');
  const B = board(db, L());
  assert.equal(B.route(db.ticket('A-1')), 'janitor', 'an outcome with no repository, in a stream with no key');
  assert.equal(B.route(db.ticket('B-1')), 'janitor', 'the label beats the repository');
  assert.equal(B.route(db.ticket('C-1')), 'app', 'a keyed stream, the label in any case');
  assert.equal(B.place.get('D').lane, 'rest', 'a label naming no stream places nothing');
  assert.equal(B.unplaced(db.ticket('A-1')), false);
});

test('an outcome in the catch-all asks which work stream runs it; his answer is its label, and it runs there', async () => {
  const db = open(':memory:');
  head(db, 'N'); leaf(db, 'N-1', 'N');
  await unstick(db, L(), {}, {});
  const q = db.openQuestion('N')?.body;
  assert.ok(q, 'it is asked');
  assert.match(q.asked ?? q.text, /Which work stream runs/);
  assert.deepEqual(q.choices.map(c => c.label), ['app', 'janitor'], 'the live streams, never the catch-all');
  await unstick(db, L(), {}, {});
  assert.equal(db.entries('N', 'question').length, 1, 'asked once');
  answer(db, 'N', { round: 1, choice: 'janitor' });
  await unstick(db, L(), {}, {});
  assert.equal(streamOf(db.ticket('N')), 'janitor');
  assert.equal(board(db, L()).route(db.ticket('N-1')), 'janitor');
  assert.ok(schedule(db, L()).some(p => p.ticket.id === 'N-1'), 'it starts');
});

test('a label added in the tracker closes the question with no answer; an outcome already placed is never asked', async () => {
  const db = open(':memory:');
  head(db, 'N'); leaf(db, 'N-1', 'N');
  head(db, 'P', { repo: 'web' }); leaf(db, 'P-1', 'P');
  await unstick(db, L(), {}, {});
  assert.deepEqual(db.openQuestionIds(), ['N']);
  db.upsertTicket({ id: 'N', source: 'local', labels: ['stream:app'] });
  await unstick(db, L(), {}, {});
  assert.equal(db.openQuestion('N'), null);
  assert.equal(db.entries('P', 'question').length, 0);
});

test('a board with only a catch-all asks nothing', async () => {
  const db = open(':memory:');
  head(db, 'N'); leaf(db, 'N-1', 'N');
  await unstick(db, layoutOf([{ id: 'main', catchAll: true, slots: 2 }], 2, []), {}, {});
  assert.equal(db.openQuestion('N'), null);
});

test('his answer goes to the tracker as the stream: label, once, and a pull that came first does not move it back', async () => {
  const db = open(':memory:');
  head(db, 'N', { source: 'linear' }); leaf(db, 'N-1', 'N', { source: 'linear' });
  const writes = [];
  const tracker = { name: 'linear', setStream: async (id, s) => { writes.push([id, s]); } };
  await unstick(db, L(), { tracker }, {});
  answer(db, 'N', { round: 1, choice: 'janitor' });
  await unstick(db, L(), { tracker }, {});
  assert.deepEqual(writes, [['N', 'janitor']]);
  db.upsertTicket({ id: 'N', source: 'linear', labels: [] }); // an older read of the tracker
  await unstick(db, L(), { tracker }, {});
  assert.deepEqual(writes, [['N', 'janitor']], 'written once');
});

test('a config that lists outcomes in a stream loads; the lists become labels once and leave the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-stream-'));
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({ slots: 2, lanes: [{ id: 'app', key: 'repo', values: ['web'], slots: 1, outcomes: ['A'] }, { id: 'janitor', slots: 1, outcomes: ['B', 'GONE'] }, { id: 'rest', catchAll: true, slots: 0 }] }));
  const cfg = loadConfig(file);
  assert.deepEqual(cfg.streamLists, { app: ['A'], janitor: ['B', 'GONE'] });
  assert.ok(cfg.lanes.every(l => !('outcomes' in l)));
  const db = open(':memory:');
  head(db, 'A'); head(db, 'B'); leaf(db, 'B-1', 'B');
  let dropped = 0;
  assert.deepEqual(moveStreamLists(db, cfg.streamLists, () => dropped++), { n: 2, of: 3 }, 'an outcome the engine does not hold is left out');
  assert.equal(dropped, 1);
  assert.deepEqual(moveStreamLists(db, {}, () => dropped++), { n: 0, of: 0 });
  assert.equal(dropped, 1, 'nothing listed: the file is not written');
  assert.equal(streamOf(db.ticket('A')), 'app');
  assert.equal(board(db, cfg).route(db.ticket('B-1')), 'janitor');
  assert.equal(dropStreamLists(file), true);
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).lanes.every(l => !('outcomes' in l)));
  assert.equal(dropStreamLists(file), false);
  assert.deepEqual(loadConfig(file).streamLists, {});
  head(db, 'C', { labels: ['stream:app'] });
  moveStreamLists(db, { janitor: ['C'] });
  assert.equal(streamOf(db.ticket('C')), 'app', 'a label already on the outcome stands');
});

test('a ticket or outcome filed under an outcome with a stream: label carries it; a gate does not', async () => {
  const db = open(':memory:');
  head(db, 'S', { labels: ['stream:janitor'] }); head(db, 'S-2', { parent: 'S' });
  const adapters = { tracker: local({ db }) };
  const id = await fileChild(db, adapters, 'S-2', { title: 'Fix one', body: 'x', job: 'build', key: 'k1' });
  assert.equal(streamOf(db.ticket(id)), 'janitor');
  const beside = await fileChild(db, adapters, 'S', { title: 'New outcome', body: 'x', job: 'review', key: 'k2', under: null });
  assert.equal(streamOf(db.ticket(beside)), 'janitor', 'an outcome filed beside its source');
  assert.equal(board(db, L()).place.get(beside).lane, 'janitor');
  assert.deepEqual(fileLabels({ kind: 'work', job: 'build', defaultJob: 'build', repo: 'web', stream: 'janitor' }), ['repo:web', 'stream:janitor']);
  assert.deepEqual(fileLabels({ kind: 'gate', stream: 'janitor', gateLabels: ['gate'] }), ['gate']);
});

test('lanes by label share the machine total; a config of keyed lanes only uses the sum', () => {
  assert.equal(L().total, 2);
  assert.equal(layoutOf([{ id: 'a', key: 'repo', values: ['x'], slots: 3 }, { id: 'b', key: 'repo', values: ['y'], slots: 3 }], 2, []).total, 6);
});

test('the canvas follows: a stream label added sends the outcome with its new lane and a board signal on the stream', async () => {
  const db = open(':memory:');
  head(db, 'N'); leaf(db, 'N-1', 'N');
  const srv = createApi(db, { lanes: LANES, slots: 2 }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const ac = new AbortController();
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/stream`, { signal: ac.signal });
    const reader = r.body.getReader(), seen = [];
    let buf = '';
    setTimeout(() => db.upsertTicket({ id: 'N', source: 'local', labels: ['stream:janitor'] }), 50);
    while (!(seen.some(e => e.event === 'ticket' && e.data.id === 'N') && seen.some(e => e.event === 'board'))) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      const parts = buf.split('\n\n'); buf = parts.pop();
      for (const p of parts) { const ev = /^event: (.+)$/m.exec(p)?.[1], data = /^data: (.+)$/m.exec(p)?.[1]; if (ev) seen.push({ event: ev, data: JSON.parse(data) }); }
    }
    assert.equal(seen.find(e => e.event === 'ticket' && e.data.id === 'N').data.lane, 'janitor');
  } finally { ac.abort(); await new Promise(r => srv.close(r)); }
});

test('each tracker files a stream: label and sets one in place of another', async () => {
  const gh = fakeGithubIssues(), g = githubIssues({ apiKey: 'k', repo: 'o/r', fetchImpl: gh.fetchImpl });
  const a = await g.create({ title: 'A', body: 'Work.', key: 'k:a', stream: 'app' });
  assert.ok(gh.find(a.id).labels.includes('stream:app'));
  await g.setStream(a.id, 'janitor');
  assert.deepEqual(gh.find(a.id).labels.filter(l => l.startsWith('stream:')), ['stream:janitor']);
  const jr = fakeJira(), j = jira({ apiKey: 'k', email: FAKE_EMAIL, site: 'example.atlassian.net', team: 'PROJ', fetchImpl: jr.fetchImpl });
  const b = await j.create({ title: 'B', body: 'Work.', key: 'k:b', stream: 'app' });
  await j.setStream(b.id, 'janitor');
  assert.deepEqual(jr.find(b.id).labels.filter(l => l.startsWith('stream:')), ['stream:janitor']);
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    const q = body.query;
    const data = /labels\{nodes\{id name\}\}/.test(q) ? { issue: { id: 'uuid-5', team: { id: 'team-1' }, labels: { nodes: [{ id: 'l-web', name: 'repo:web' }, { id: 'l-old', name: 'stream:app' }] } } }
      : /issueLabels\(/.test(q) ? { issueLabels: { nodes: [] } } : /issueLabelCreate/.test(q) ? { issueLabelCreate: { issueLabel: { id: 'l-j' } } } : { issueUpdate: { success: true } };
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000', 'x-ratelimit-requests-reset': '0' }) });
  };
  await linear({ apiKey: 'k', team: 'OSS', fetchImpl }).setStream('OSS-5', 'janitor');
  assert.deepEqual(calls.find(c => /issueLabelCreate/.test(c.query)).variables.input, { teamId: 'team-1', name: 'stream:janitor' });
  assert.deepEqual(calls.find(c => /issueUpdate/.test(c.query)).variables, { i: 'uuid-5', l: ['l-web', 'l-j'] });
});
