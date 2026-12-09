import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';

test('meta reads, writes and deletes one key; kvKeys and kvDelete work the intake table', () => {
  const db = open();
  assert.equal(db.meta('x'), null);
  db.meta('x', 3);
  assert.equal(db.meta('x'), '3');
  db.meta('x', null);
  assert.equal(db.meta('x'), null);
  db.kv('p:1', 1); db.kv('p:2', 1); db.kv('q:1', 1);
  assert.deepEqual(db.kvKeys('p:'), ['p:1', 'p:2']);
  assert.equal(db.kvDelete('p:1'), true);
  assert.deepEqual(db.kvKeys('p:'), ['p:2']);
});

test('a run that ends by any route drops its start-failure count', () => {
  const db = open();
  for (const id of ['T1', 'T2']) { db.upsertTicket({ id, source: 'local' }); db.startRun({ id: `r-${id}`, ticket: id, job: 'build' }); db.alarm({ key: `start:r-${id}` }); db.alarm({ key: `start:r-${id}` }); }
  assert.ok(db.moveRun('r-T1', ['running'], 'failed'));
  assert.equal(db.alarmed('start:r-T1').count, 0);
  assert.equal(db.alarmed('start:r-T2').count, 2); // a run still going keeps its count
});

test('the account records sum inside a window, ignore a repeated key and keep the exhausted time', () => {
  const db = open();
  assert.equal(db.accountUntil('a'), 0);
  db.setAccountUntil('a', 50);
  assert.equal(db.accountUntil('a'), 50);
  db.addAccountUsage('k', 'a', 2, 100);
  db.addAccountUsage('k', 'a', 2, 100);
  assert.equal(db.accountUsage('a', 0), 2);
  assert.equal(db.accountUsage('a', 100), 0);
});
