import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';

test('the kernel owns meta, intake and the account tables: no other module writes them with raw SQL', () => {
  for (const f of ['src/controller.mjs', 'adapters/tracker/linear.mjs', 'adapters/accounts/index.mjs']) {
    const text = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /(INSERT (OR \w+ )?INTO|DELETE FROM|UPDATE) +(meta|intake|account_usage|account_state)\b/i, f);
  }
});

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
  for (const id of ['T1', 'T2']) { db.upsertTicket({ id, source: 'local' }); db.startRun({ id: `r-${id}`, ticket: id, job: 'build' }); db.meta(`startfails:r-${id}`, 2); }
  assert.ok(db.moveRun('r-T1', ['running'], 'failed'));
  assert.equal(db.meta('startfails:r-T1'), null);
  assert.equal(db.meta('startfails:r-T2'), '2'); // a run still going keeps its count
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
