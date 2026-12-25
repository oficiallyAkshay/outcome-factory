// The engine never reads tracker comments (owner, 2026-12-10: "The system shouldn't rely on comments from linear in any
// manner."). Answers live in the engine's database; each one goes to the tracker ticket once, as a record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { ask, raise, answer, takeNote, repost } from '../src/questions.mjs';
import { validate, SCHEMAS } from '../src/schema.mjs';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const Q = { suggestion: 'Blue', evidence: 'a test', text: 'Which colour?', choices: ['Blue', 'Green'], need: { kind: 'ticket' } };

function fakeLinear(issues) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const data = /issues\(/.test(body.query) ? { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues } }
      : /attachments\(/.test(body.query) ? { attachments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } : {};
    return new Response(JSON.stringify({ data }), { status: 200, headers: { 'x-ratelimit-requests-remaining': '1000' } });
  };
  return { fetchImpl, calls };
}
const issue = id => ({ id: `uuid-${id}`, identifier: id, title: `Title ${id}`, sortOrder: -1, updatedAt: '2026-12-01T00:00:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] },
  comments: { nodes: [{ id: 'c1', body: 'Green', createdAt: '2026-12-02T00:00:00.000Z', user: { id: 'u1' } }] } });

test('a comment typed on the tracker changes nothing: the pull neither asks for comments nor makes a note of one', async () => {
  const f = fakeLinear([issue('T-1')]);
  const db = open();
  db.kv('linear:since', '2026-11-30T00:00:00.000Z');
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, commenters: ['u1'] /* an older config: accepted, ignored */ });
  const evs = await t.pull(db);
  assert.deepEqual(evs.map(e => e.type), ['ticket.upsert']);
  assert.ok(!f.calls.some(c => /comments/.test(c.query)), 'no query reads comments');
  assert.equal(t.owners, undefined, 'no list of accounts whose comments count');
});

test('a comment webhook is ignored, and the webhook asks Linear for issue changes only', async () => {
  const db = open(':memory:', { now: () => NOW });
  const t = linear({});
  const comment = { action: 'create', type: 'Comment', webhookTimestamp: NOW, data: { id: 'c9', body: 'Green', issueId: 'uuid-12', userId: 'u1', issue: { identifier: 'ENG-12' } } };
  assert.equal(t.hook.event(comment, { db, now: () => NOW }), null);
  const sent = [];
  const fetchImpl = async (url, init) => { const b = JSON.parse(init.body); sent.push(b); return new Response(JSON.stringify({ data: /teams/.test(b.query) ? { teams: { nodes: [{ id: 'team-1' }] } } : { webhookCreate: { success: true } } }), { status: 200 }); };
  await linear({ apiKey: 'k', team: 'ENG', fetchImpl }).webhook('https://x.test/hooks/linear', 's');
  assert.deepEqual(sent.find(b => /webhookCreate/.test(b.query)).variables.input.resourceTypes, ['Issue']);
});

test('the commenters setting of an older config still loads', () => {
  const cfg = { tracker: { kind: 'linear', team: 'ENG', commenters: ['u2'] } };
  assert.deepEqual(validate(SCHEMAS.config, cfg).filter(e => /commenters/.test(e.path)), []);
});

test('a tracker note stored before this change neither answers an open question nor instructs a run', async () => {
  const db = open();
  db.upsertTicket({ id: 'ENG-12', source: 'linear' });
  ask(db, 'ENG-12', Q);
  let read = 0;
  const ctl = createController(db, { adapters: { tracker: { name: 'linear' }, agent: { interpret: async n => { read++; return { kind: 'answer', text: n.text }; } } } });
  db.addEvent({ key: 'linear:comment:c1', source: 'linear', type: 'note', ticket: 'ENG-12', payload: { text: 'Green', author: 'u1' } });
  await ctl.tick(); await ctl.settle();
  assert.deepEqual(db.entries('ENG-12', 'answer'), []);
  assert.deepEqual(db.entries('ENG-12', 'instruction'), []);
  assert.equal(read, 0, 'no agent reads it');
  assert.ok(db.openQuestion('ENG-12'), 'the question stays open');
});

test('the question posted to the tracker says to answer in the app', async () => {
  const db = open();
  db.upsertTicket({ id: 'A-1', source: 't' });
  const posts = [];
  await raise(db, 'A-1', Q, { tracker: { comment: async (t, text) => { posts.push(text); } } });
  assert.match(posts[0], /Answer in the app\./);
  assert.doesNotMatch(posts[0], /Reply in your own words/);
});

test('an answer from the app goes to its tracker ticket once, under its own stable key', async () => {
  const db = open();
  db.upsertTicket({ id: 'A-2', source: 't' });
  const posts = [];
  const tracker = { comment: async (t, text, key) => { posts.push({ t, text, key }); } };
  await raise(db, 'A-2', Q, { tracker });
  assert.equal(answer(db, 'A-2', { round: 1, choice: 'Green', text: 'and make it bold' }), true);
  await repost(db, { tracker }); await repost(db, { tracker });
  assert.deepEqual(posts.slice(1), [{ t: 'A-2', text: 'Answer to question 1 on A-2: Green: and make it bold', key: 'a:A-2:1' }]);
});

test('a chat answer goes to the tracker ticket too', async () => {
  const db = open();
  db.upsertTicket({ id: 'A-3', source: 't' });
  ask(db, 'A-3', Q);
  await takeNote(db, 'A-3', { id: 'chat:1', text: 'Blue', source: 'chat' });
  const keys = [];
  await repost(db, { tracker: { comment: async (t, x, key) => { keys.push(key); } } });
  assert.ok(keys.includes('a:A-3:1'));
});

test('a failed answer post never holds the answer, is sent again, survives a restart, and lands once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-answer-post-'));
  const path = join(dir, 'w.db');
  let db = open(path);
  db.upsertTicket({ id: 'A-4', source: 't' });
  ask(db, 'A-4', Q);
  const down = { comment: async (t, x, key) => { if (key.startsWith('a:')) throw new Error('tracker down'); } };
  answer(db, 'A-4', { round: 1, choice: 'Blue' });
  await repost(db, { tracker: down }); await repost(db, { tracker: down }); await repost(db, { tracker: down });
  assert.equal(db.entries('A-4', 'answer').length, 1, 'the answer took effect');
  assert.equal(db.openQuestion('A-4'), null);
  assert.match(db.alarms().find(a => a.ticket === 'A-4')?.text ?? '', /answer to question 1 is not posted to the tracker after 3 tries/);
  db.close();
  db = open(path); // a restart
  const keys = [];
  const up = { comment: async (t, x, key) => { keys.push(key); } };
  await repost(db, { tracker: up }); await repost(db, { tracker: up });
  assert.deepEqual(keys, ['a:A-4:1']);
  assert.deepEqual(db.alarms().filter(a => a.ticket === 'A-4'), [], 'the alarm clears when it lands');
  db.close();
});

test('an owed answer post with no stored answer is dropped and posts nothing', async () => {
  const db = open();
  db.kv('answer-post:A-5:1', '1');
  const keys = [];
  await repost(db, { tracker: { comment: async (t, x, key) => { keys.push(key); } } });
  assert.deepEqual(keys, []);
  assert.deepEqual(db.kvKeys('answer-post:'), []);
});

test('an answer post the tracker refuses as invalid is tried once, not again, and leaves one alarm that says so', async () => {
  const db = open();
  db.upsertTicket({ id: 'A-6', source: 't' });
  ask(db, 'A-6', Q);
  answer(db, 'A-6', { round: 1, choice: 'Blue' });
  let tries = 0;
  const refusing = { comment: async () => { tries++; throw Object.assign(new Error('linear: Argument Validation Error'), { status: 400 }); } };
  for (let i = 0; i < 5; i++) await repost(db, { tracker: refusing });
  assert.equal(tries, 1, 'a refused post is final');
  assert.deepEqual(db.kvKeys('answer-post:'), [], 'the post is owed no more');
  const alarms = db.alarms().filter(a => a.ticket === 'A-6');
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].count, 1);
  assert.match(alarms[0].text, /the tracker refused it and it is not sent again: linear: Argument Validation Error/);
});

for (const [why, row] of [['a cancelled ticket', { id: 'A-7', source: 't', intent: 'cancelled' }], ['a draft id with no tracker issue', { id: 'DL-a7', source: 'ui' }]]) {
  test(`no answer post is tried for ${why}`, async () => {
    const db = open();
    db.upsertTicket(row);
    db.setTracker('t'); // a draft stored before the tracker was connected, as on a live board
    db.kv(`answer-post:${row.id}:1`, '1');
    db.addEntry({ ticket: row.id, kind: 'answer', round: 1, key: `a:${row.id}:1`, body: { choice: 'Blue' } });
    const keys = [];
    await repost(db, { tracker: { comment: async (t, x, key) => { keys.push(key); } } });
    assert.deepEqual(keys, []);
    assert.deepEqual(db.kvKeys('answer-post:'), []);
    assert.deepEqual(db.alarms().filter(a => a.ticket === row.id), []);
  });
}
