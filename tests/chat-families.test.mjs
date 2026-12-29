// The intake check knows every key the planted chat press, the chat records and the chat answers check write (OSS-9009).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open, ownerOfKey } from '../src/db.mjs';
import { plantedPress } from '../src/chat-plant.mjs';

test('a planted press records a start and an end with the intake check on', async () => {
  const db = open(':memory:', { families: true });
  const drive = async ctx => { ctx.start(); ctx.end('ready'); };
  const seen = [];
  for (let i = 0; i < 8; i++) seen.push(await plantedPress(db, drive));
  const q = seen.filter(x => x.kind === 'question');
  assert.deepEqual(q.map(x => x.place), ['needs', 'graph', 'needs', 'graph']);
  assert.deepEqual(q.map(x => x.held), [false, false, false, true]);
  assert.deepEqual(seen.filter(x => x.kind === 'proof').map(x => x.held), [false, false, false, true]);
  for (const k of [...db.kvKeys('chat-press:'), ...db.kvKeys('chats-press:')]) assert.ok(ownerOfKey(k));
  assert.equal(db.kvKeys('chat-press:').filter(k => k.endsWith(':start')).length, 4);
  assert.equal(db.kvKeys('chat-press:').filter(k => k.endsWith(':end')).length, 4);
  assert.equal(db.kvKeys('chats-press:').filter(k => k.endsWith(':start')).length, 8);
});

test('every kv name the chat files write has an owner family', () => {
  const names = ['chat-plant:runs', 'chat-press:1-a:start', 'chat-press:1-a:end', 'chats-press:1-a:start', 'chats-press:1-a:end', 'chats-opens:ticket:k',
    'chatcase:case:00000001', 'chatcase:turn', 'chatcase:open', 'chatcase:ticket:k', 'chatcase:more:fp', 'chatcase:asked:fp:3', 'chatcase:askq:fp', 'chatcase:askq:fp:done'];
  for (const n of names) assert.ok(ownerOfKey(n), `${n} has no family`);
  // The constants in the three files stay in step with the names above.
  const src = ['chat-plant', 'chat-presses', 'chat-answers', 'chats-opens'].map(f => readFileSync(new URL(`../src/${f}.mjs`, import.meta.url), 'utf8')).join('\n');
  for (const lit of src.match(/'(chat[a-z-]*:[a-z:-]*)'/g) ?? []) assert.ok(ownerOfKey(lit.slice(1, -1)), `${lit} has no family`);
});
