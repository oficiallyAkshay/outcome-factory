// The actions the proof chat lists (src/chat-kinds.mjs PROOF): each is accepted, refused in plain words and pressed twice here, through the
// route the contract names with the ids filled in, as the app presses it. A question lists none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { typedProof } from './fixtures/proof.mjs';
import { QUESTION, PROOF, routeOf } from '../src/chat-kinds.mjs';
import { readMessages, prepareChat } from '../src/chat-service.mjs';

const lanes = [{ id: 'of', key: 'repo', values: ['r'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1 }];
const DISK = typedProof({ trigger: { type: 'clock', every: 5, unit: 'minutes' }, source: { type: 'command', command: 'printf 42', read: 'the free disk percent', select: 'number' }, readOn: 'engine Mac',
  target: { comparison: '>=', number: 10, unit: 'percent' } });
const auth = { authorization: 'Bearer made-up', 'content-type': 'application/json' };

async function world(command = DISK.source.command) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'Parent: disk stays free', body: '## Done when\n\n- Disk stays free [disk]\n      It stays over 10 percent.\n- Pages load [pages]\n      They load.\n', job: 'review', intent: 'open', labels: ['stream:of'], repo: 'r' });
  db.readLines('O-1', [{ text: 'Disk stays free', key: 'disk' }, { text: 'Pages load', key: 'pages' }]);
  db.setTypedProof('O-1', 1, { ...DISK, source: { ...DISK.source, command } });
  db.setTypedProof('O-1', 2, DISK);
  const srv = createApi(db, { tracker: local({ db }), lanes, repos: { r: {} }, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  // The act as the chat reads gives it: its route with the ids filled in. Pressing it sends the body the act names, with `more`.
  const act = async (id, objectId = 'O-1:disk') => (await (await fetch(`${base}/api/chats/proof/${encodeURIComponent(objectId)}`, { headers: auth })).json()).acts.find(a => a.id === id);
  const press = async (id, more = {}, objectId) => {
    const a = await act(id, objectId), [method, path] = a.route.split(' ');
    const r = await fetch(`${base}${path}`, { method, headers: auth, body: JSON.stringify({ ...(a.body ?? {}), ...more }) });
    return { status: r.status, body: await r.json() };
  };
  return { db, srv, act, press };
}

import { pressesOf } from '../src/check-presses.mjs';
const ended = async db => { for (let i = 0; i < 600 && pressesOf(db).some(r => !r.end); i++) await new Promise(r => setTimeout(r, 10)); };

test('the proof contract lists its six actions, the first four quick, and the question contract lists none', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  assert.deepEqual(PROOF.acts.map(a => [a.id, a.label, a.quick, a.needsReason]), [
    ['check', 'Check now', true, false], ['check-count', 'Check and count', true, false], ['met', 'Mark met', true, true], ['remove', 'Remove the proof', true, true],
    ['edit', 'Open the edit', false, false], ['file', 'File the ticket', false, false]]);
  assert.equal(PROOF.acts.find(a => a.id === 'edit').form, 'proof-editor', 'it opens the present Edit proof form');
  assert.deepEqual(QUESTION.acts, []);
  assert.equal(routeOf(PROOF, w.db, 'O-1:disk', PROOF.acts[1]), 'POST /api/tickets/O-1/lines/1/check');
  assert.deepEqual((await w.act('check-count')).body, { count: true });
});

test('Check now and Check and count: accepted, refused in plain words, and pressed twice', async t => {
  const w = await world('sleep 0.5; printf 42'); // slow enough that the second of two presses always meets the first one's read
  t.after(() => w.srv.close());
  assert.equal((await w.press('check')).status, 202, 'answered at once; the read runs in the background');
  await ended(w.db);
  assert.deepEqual(w.db.checkIns('O-1', 1), [], 'Check now counts for nothing');
  const twice = await Promise.all([w.press('check'), w.press('check')]);
  assert.deepEqual(twice.map(r => r.status), [202, 202]);
  assert.equal(pressesOf(w.db).length, 2, 'two presses at once make one more press, so one read');
  await ended(w.db);
  await new Promise(r => setTimeout(r, 5)); // a manual and a counted reading never share one millisecond
  const counted = await Promise.all([w.press('check-count'), w.press('check-count')]);
  assert.deepEqual(counted.map(r => r.status), [202, 202]);
  await ended(w.db);
  assert.equal(w.db.checkIns('O-1', 1).length, 1, 'counted once');
  const no = await w.press('check-count');
  assert.equal(no.status, 409);
  assert.match(no.body.error, /proof of line 1 is met/);
  const none = await w.press('check', {}, 'O-1:pages');
  assert.equal(none.status, 202, 'the other proof reads alone');
});

test('Mark met needs a reason, is refused for a build session and a met line, and a second press is refused', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  const bare = await w.press('met', { by: 'owner' });
  assert.equal(bare.status, 400);
  assert.match(bare.body.error, /body is invalid: \$\.reason: missing/, 'the router refuses a missing reason first, as for every route');
  const blank = await w.press('met', { by: 'owner', reason: '   ' });
  assert.equal(blank.status, 400);
  assert.match(blank.body.error, /reason is required/, 'the handler keeps its own check for a reason of only spaces');
  assert.equal((await w.press('met', { by: 'agent', reason: 'it is' })).status, 403);
  const ok = await w.press('met', { by: 'owner', reason: 'I saw it with my own eyes.' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(w.db.lines('O-1')[0].state, 'met');
  const again = await w.press('met', { by: 'owner', reason: 'Again.' });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /already met/);
});

test('Remove needs a reason, and a second press is refused', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  const bare = await w.press('remove', { by: 'owner' });
  assert.equal(bare.status, 400, JSON.stringify(bare.body));
  assert.equal(w.db.lines('O-1')[0].proof !== null, true, 'a refused press removes nothing');
  const ok = await w.press('remove', { by: 'owner', reason: 'The disk is watched elsewhere.' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(w.db.lines('O-1')[0].proof, null);
  const again = await w.press('remove', { by: 'owner', reason: 'Again.' });
  assert.ok(again.status >= 400, 'the proof is gone');
  assert.ok(again.body.error);
});

// A reply proposes an action; the engine runs none. The edit and the filing carry what the reply proposed.
async function proposal(w, line, objectId = 'O-1:disk') {
  const chunks = [];
  const p = prepareChat(w.db, { complete: () => `Here it is.\nACTION: ${JSON.stringify(line)}` }, { kind: 'proof', id: objectId, text: 'What now?', log: () => {} });
  await p.run(c => chunks.push(c));
  return chunks.filter(c => c.type === 'tool-input-available').map(c => [c.toolName, c.input]);
}

test('Open the edit opens the Edit proof form with the proposed text; text on any other action is dropped', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  const [[name, input]] = await proposal(w, { id: 'edit', why: 'the target is low', text: 'Disk stays over 20 percent' });
  assert.equal(name, 'edit');
  assert.equal(input.text, 'Disk stays over 20 percent');
  assert.equal((await w.act('edit')).form, 'proof-editor');
  assert.equal((await w.act('edit')).route, undefined, 'a form, not a route: the engine changes nothing');
  const [[, plain]] = await proposal(w, { id: 'check', text: 'ignored' });
  assert.equal('text' in plain, false);
  assert.deepEqual(await proposal(w, { id: 'edit', text: '   ' }).then(r => r.map(x => 'text' in x[1])), [false], 'an empty text carries nothing');
  assert.deepEqual(readMessages(w.db, 'proof', 'O-1:disk').at(-1).actions.map(a => a.id), ['edit']);
  assert.equal(w.db.lines('O-1')[0].proof.target.number, 10, 'the engine ran nothing');
});

test('File the ticket files the proposed ticket under this proof\'s line through the ticket door; a bad ticket is refused in plain words; a second press files nothing more', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  const [[, input]] = await proposal(w, { id: 'file', ticket: { title: 'Free the disk', repo: 'r', body: 'The disk is nearly full.', done: ['The disk stays over 10 percent, with a test.'], line: 2, extra: 'x' } });
  assert.deepEqual(Object.keys(input.ticket).sort(), ['body', 'done', 'repo', 'title'], 'only the ticket fields are carried');
  const ticket = { title: input.ticket.title, repo: input.ticket.repo, body: input.ticket.body, done: input.ticket.done };
  assert.equal((await w.press('file', {})).status, 400);
  const bad = await w.press('file', { ticket: { ...ticket, repo: 'no-such-repo' } });
  assert.equal(bad.status, 422, JSON.stringify(bad.body));
  assert.equal(w.db.children('O-1').length, 0, 'a refused ticket files nothing');
  const ok = await w.press('file', { ticket: { ...ticket, line: 2 } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const kids = w.db.children('O-1');
  assert.deepEqual(kids.map(k => [k.line, k.title]), [[1, 'Free the disk [disk]']], 'under this proof\'s line, whatever the proposal said');
  const again = await w.press('file', { ticket });
  assert.equal(w.db.children('O-1').length, 1, 'a second press files no second ticket');
  assert.equal(again.status, 409);
  assert.match(again.body.error, /already filed under line 1/);
});
