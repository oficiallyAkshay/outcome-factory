import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';

test('a job process refuses a bad value and an unknown name in the intake table', () => {
  const db = open(':memory:', { job: true });
  assert.throws(() => db.kv('made-up:one', '1'), /no declared family/);
  assert.throws(() => db.kv('cell:goes:run-1', 'soon'), /shape ms/);
  assert.throws(() => db.kv('push:told', 'not json'), /shape json/);
  assert.throws(() => db.kv('keyed:T-1', 'yes'), /shape flag/);
  db.kv('cell:goes:run-1', '123');
  db.kvJson('push:told', []);
  assert.equal(db.kv('cell:goes:run-1'), '123');
});

test('addEvent refuses a pr.merged payload with no number', () => {
  const db = open(':memory:');
  assert.throws(() => db.addEvent({ key: 'a', source: 'github', type: 'pr.merged', payload: {} }), /number/);
  assert.throws(() => db.addEvent({ key: 'b', source: 'github', type: 'pr.merged' }), /number/);
  assert.equal(db.addEvent({ key: 'c', source: 'github', type: 'pr.merged', payload: { number: 7 } }), true);
  assert.equal(db.addEvent({ key: 'd', source: 'github', type: 'note', payload: {} }), true);
});

test('the openapi spec declares the restart body', () => {
  const spec = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
  const body = spec.paths['/api/tickets/{id}/restart'].post.requestBody;
  assert.equal(body.content['application/json'].schema.properties.note.type, 'string');
});

test('a job waits 30 seconds for its turn to write, and the engine 5', () => {
  const wait = db => db.raw.prepare('PRAGMA busy_timeout').get().timeout;
  assert.equal(wait(open(':memory:', { job: true })), 30_000);
  assert.equal(wait(open(':memory:')), 5000);
});
