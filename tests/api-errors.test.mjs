import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

async function serve(opts = {}, db = open()) {
  const srv = createApi(db, opts).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, db, base: `http://127.0.0.1:${srv.address().port}` };
}
const shape = async (r, status, code) => {
  assert.equal(r.status, status);
  const b = await r.json();
  assert.equal(typeof b.error, 'string');
  assert.equal(b.code, code);
  return b;
};

test('every API error has one shape: a message in error and a machine code in code', async () => {
  const web = mkdtempSync(join(tmpdir(), 'of-web-'));
  const { srv, base } = await serve({ token: 't', web, cors: ['http://ok.invalid'] });
  const auth = { authorization: 'Bearer t' };
  await shape(await fetch(`${base}/api/nothing`), 404, 'not_found');
  await shape(await fetch(`${base}/api/tickets`, { method: 'DELETE' }), 405, 'method_not_allowed');
  await shape(await fetch(`${base}/api/tickets/x/restart`, { method: 'POST' }), 401, 'unauthorized');
  await shape(await fetch(`${base}/api/tickets/x/restart`, { method: 'POST', headers: { ...auth, origin: 'http://bad.invalid' } }), 403, 'forbidden');
  await shape(await fetch(`${base}/api/tickets/nope`, { headers: auth }), 404, 'not_found');
  await shape(await fetch(`${base}/missing.html`), 404, 'not_found');
  srv.close(); srv.closeAllConnections?.();
});

test('a failed cancel answers with the error shape, not the domain result', async () => {
  const { srv, base } = await serve();
  const b = await shape(await fetch(`${base}/api/runs/nope/cancel`, { method: 'POST' }), 404, 'not_found');
  assert.equal(b.ok, undefined);
  srv.close(); srv.closeAllConnections?.();
});

test('a 500 hides the internal text and the server logs it', async () => {
  const db = open();
  db.tickets = () => { throw new Error('SQLITE_ERROR: no such table secret_table'); };
  const logged = [];
  const { srv, base } = await serve({ log: (...a) => logged.push(a) }, db);
  const b = await shape(await fetch(`${base}/api/tickets`), 500, 'internal');
  assert.doesNotMatch(JSON.stringify(b), /secret_table|SQLITE/);
  assert.ok(logged.some(a => /secret_table/.test(a.map(String).join(' '))), 'the error reaches the log');
  srv.close(); srv.closeAllConnections?.();
});

test('a bad body is a 400 with the code bad_request', async () => {
  const { srv, base } = await serve();
  const b = await shape(await fetch(`${base}/api/lanes/x`, { method: 'POST', body: '{"mode":"bad"}' }), 400, 'bad_request');
  assert.match(b.error, /\$\.mode: not one of/);
  assert.ok(b.details.some(d => d.startsWith('$.mode')), 'the faults are listed');
  srv.close(); srv.closeAllConnections?.();
});

test('a 2 MiB body gets a delivered 413 with the error shape, on the API and on a hook', async () => {
  const { srv, base } = await serve({ hooks: { github: 's3' } });
  const big = 'x'.repeat(2 << 20);
  await shape(await fetch(`${base}/api/lanes/x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: big }), 413, 'payload_too_large');
  await shape(await fetch(`${base}/hooks/github`, { method: 'POST', body: big }), 413, 'payload_too_large');
  srv.close(); srv.closeAllConnections?.();
});

test('a signed hook body that breaks the converter answers 400 in the error shape, not 500', async () => {
  const { createHmac } = await import('node:crypto');
  const { srv, base } = await serve({ hooks: { linear: 's3' } });
  const raw = 'null';
  const sig = createHmac('sha256', 's3').update(raw).digest('hex');
  await shape(await fetch(`${base}/hooks/linear`, { method: 'POST', headers: { 'linear-signature': sig }, body: raw }), 400, 'bad_request');
  srv.close(); srv.closeAllConnections?.();
});

test('the CORS preflight allows Idempotency-Key and Last-Event-ID for a listed origin', async () => {
  const { srv, base } = await serve({ cors: ['http://ok.invalid'] });
  const pre = await fetch(`${base}/api/goals`, { method: 'OPTIONS', headers: { origin: 'http://ok.invalid', 'access-control-request-method': 'POST' } });
  const allowed = pre.headers.get('access-control-allow-headers') ?? '';
  assert.match(allowed, /idempotency-key/);
  assert.match(allowed, /last-event-id/);
  srv.close(); srv.closeAllConnections?.();
});

test('a database fault on a lesson update is a 500, not a status validation 400', async () => {
  const db = open();
  db.setLesson = () => { throw new Error('database is locked'); };
  const { srv, base } = await serve({}, db);
  const bad = await fetch(`${base}/api/lessons/x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'nope' }) });
  assert.equal(bad.status, 400);
  const r = await fetch(`${base}/api/lessons/x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'kept' }) });
  assert.equal(r.status, 500);
  srv.close(); srv.closeAllConnections?.();
});
