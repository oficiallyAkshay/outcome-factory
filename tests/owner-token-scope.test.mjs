// The token in engine.json opens no owner-only route; the owner credential does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask } from '../src/questions.mjs';
import { claim, claimFile, ownerToken, keepOwnerToken, newToken } from '../src/claim.mjs';

async function start(token) {
  const db = open();
  db.upsertTicket({ id: 'A-1', source: 't' });
  ask(db, 'A-1', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'Which colour?', choices: ['Blue', 'Green'] });
  const srv = createApi(db, { lanes: [], token, log: () => {}, caller: async () => null }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const post = (bearer, path, b) => fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/A-1/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, body: JSON.stringify(b) });
  return { srv, post };
}

test('the engine file token gets 401 on the answer route; the owner credential answers; the app and command line read it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'of-owner-'));
  const owner = newToken();
  keepOwnerToken({ home, token: owner, env: {} });
  claim({ home, port: 1, version: '1', token: owner });
  const fileTok = JSON.parse(readFileSync(claimFile(home), 'utf8')).token;
  assert.notEqual(fileTok, owner);
  assert.equal(ownerToken({ home, env: {} }), owner);
  assert.equal(ownerToken({ home, env: { OF_TOKEN: 'x' } }), 'x');
  const s = await start(owner);
  try {
    const r = await s.post(fileTok, 'answer', { round: 1, choice: 'Blue' });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).code, 'owner_only');
    assert.equal((await s.post(fileTok, 'notes', { text: 'hi' })).status, 401);
    assert.equal((await s.post(owner, 'answer', { round: 1, choice: 'Blue' })).status, 201);
    assert.equal((await fetch(`http://127.0.0.1:${s.srv.address().port}/api/tickets`, { headers: { authorization: `Bearer ${fileTok}` } })).status, 200);
  } finally { s.srv.close(); }
});
