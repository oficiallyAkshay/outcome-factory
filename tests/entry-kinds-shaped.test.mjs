import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCHEMAS } from '../src/schema.mjs';
import { open } from '../src/db.mjs';

const mem = () => open(':memory:');

test('every stored entry kind has required fields', () => {
  for (const k of ['proof', 'fault', 'saved', 'resumed', 'session', 'oldwait']) {
    const d = SCHEMAS.entry.$defs[k];
    assert.ok(d.required?.length || d.anyOf?.every(a => a.required?.length), `${k} has no required fields`);
  }
});

test('rewriting a resumed entry with a bad body throws, and the stored body stays', () => {
  const db = mem();
  db.addEntry({ ticket: 'T-1', kind: 'resumed', key: 'resumed:r1:1', body: { run: 'r1', how: 'handover' } });
  assert.throws(() => db.rewriteEntry('resumed:r1:1', { how: 'session' }), /invalid resumed entry body/);
  assert.equal(db.entries('T-1', 'resumed')[0].body.how, 'handover');
  assert.equal(db.rewriteEntry('resumed:r1:1', { run: 'r1', how: 'session' }), true);
});

test('patching an entry into a bad body throws', () => {
  const db = mem();
  db.addEntry({ ticket: 'T-1', kind: 'fault', key: 'fault:a', body: { code: 'unknown' } });
  assert.throws(() => db.patchEntry('fault:a', { code: undefined }), /invalid fault entry body/);
  assert.equal(db.patchEntry('fault:a', { fix: 'F' }), true);
});

test('an entry body missing its required fields is refused on add', () => {
  const db = mem();
  assert.throws(() => db.addEntry({ ticket: 'T-1', kind: 'session', key: 's', body: { run: 'r' } }), /invalid session/);
  assert.throws(() => db.addEntry({ ticket: 'T-1', kind: 'oldwait', key: 'o', body: {} }), /invalid oldwait/);
});
