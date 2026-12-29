// `slots check --here-only` prints one number: the proof of "This Mac runs only what must" reads its output as that number.
// The run lines come only with --list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { recordRoute } from '../src/route-order.mjs';

const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));

test('the here-only check prints one number alone, and its run lines only with --list', t => {
  const home = mkdtempSync(join(tmpdir(), 'of-here-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home, OF_HOME: home };
  const run = args => execFileSync(process.execPath, [bin, ...args], { cwd: home, env, encoding: 'utf8' });
  run(['init']);
  const db = open(join(home, 'state', 'work.db'));
  db.upsertTicket({ id: 'p1', source: 'test', job: 'build', repo: 'far' });
  assert.ok(db.startRun({ id: 'p1#1', ticket: 'p1', job: 'build', lane: 'x', owner: 'me' }));
  db.setStep('p1#1', 'design/draw', 'running');
  recordRoute(db, { run: 'p1#1', ticket: 'p1', kind: 'start', took: 'local', could: ['burst', 'remote', 'local'] });
  db.close();
  assert.match(run(['slots', 'check', '--here-only', '--hours', '24']), /^\d+\n$/);
  const listed = run(['slots', 'check', '--here-only', '--list']).trim().split('\n');
  assert.equal(listed.length, 2);
  assert.match(listed[0], /^p1 design\/draw start at /);
  assert.match(listed[1], /^\d+$/);
});
