import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { diagnose } from '../src/diagnose.mjs';
import { CODES } from '../src/fault-record.mjs';

const gone = async () => new Response(JSON.stringify({ errors: [{ message: 'Entity not found: Issue' }] }), { status: 200 });

test('a read of a missing issue raises ticket-gone, and the run record reads back as that cause', async () => {
  assert.ok(CODES['ticket-gone']);
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: gone });
  const err = await t.files('T-9').then(() => null, e => e);
  assert.match(err.message, /Entity not found: Issue/);
  assert.equal(err.faultCause, 'ticket-gone');
  const d = diagnose(open(':memory:'), { ticket: 'T-9', run: 'T-9#1', sid: 'build/make', error: err.message, cause: err.faultCause });
  assert.equal(d.kind, 'ticket-gone');
  assert.equal(d.where, 'engine');
});

test('a run record with the error text alone and no cause reads back as ticket-gone', () => {
  const d = diagnose(open(':memory:'), { ticket: 'T-9', run: 'T-9#1', sid: 'build/make', error: 'linear: Entity not found: Issue' });
  assert.equal(d?.kind, 'ticket-gone');
  assert.equal(d.where, 'engine');
});
