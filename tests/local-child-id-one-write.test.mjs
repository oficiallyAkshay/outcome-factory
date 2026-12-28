// A child's number is picked inside the write: two handles on one database never take the same id, and no ticket is lost.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';

test('two creates under one parent from two handles keep both tickets under different ids', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'child-id-')), 'board.db');
  const a = open(path, { log: () => {} }), b = open(path, { log: () => {} });
  a.upsertTicket({ id: 'P-1', source: 'local', title: 'Parent', job: 'review' });
  const first = local({ db: a });
  // The other handle's create lands just after this handle looked for a free number. Outside a write, that is the gap where
  // the id is taken twice; inside one the other handle's write waits, so it is run once this write has ended.
  let late = null, fired = false;
  const slow = { ...b, ticket(id) {
    const out = b.ticket(id);
    if (!fired && id === 'P-1-1') { fired = true; if (b.inTx()) late = () => first.create({ title: 'First', parent: 'P-1' }); else first.create({ title: 'First', parent: 'P-1' }); }
    return out;
  } };
  const made2 = await local({ db: slow }).create({ title: 'Second', parent: 'P-1' });
  const made1 = late ? await late() : null;
  const kids = a.tickets().filter(t => t.parent === 'P-1');
  assert.equal(kids.length, 2, 'both tickets are kept');
  assert.deepEqual(kids.map(t => t.title).sort(), ['First', 'Second']);
  assert.ok(made2.id && (!made1 || made1.id !== made2.id));
});
