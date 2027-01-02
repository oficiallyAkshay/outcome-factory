// The proof of "Reports name failing code" runs `outcome-factory help | grep 'faults .*--reports'` and then `faults --reports`. The count of 2 it
// read for days was the "no record yet" of each counted repository; an audit that gave no read still leaves a record and ends it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { keepPosthog, reportsLines, reportsDetail, reportsNow, COUNTED_REPOS } from '../src/posthog-record.mjs';

const OF = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
const T0 = Date.parse('2027-01-02T12:00:00Z');

test('help lists faults --reports, so the proof reads the report check and never the row count of watch_findings', () => {
  const r = spawnSync(process.execPath, [OF, 'help'], { encoding: 'utf8' });
  assert.match(r.stdout, /faults .*--reports/);
});

test('an audit with no read leaves a record for each counted repository: the count goes from 2 to 0, with the three counts printed', () => {
  const db = open(':memory:', { now: () => T0 });
  assert.deepEqual(reportsLines(db).slice(0, 3), ['2', `record: ${COUNTED_REPOS[0]} has no record yet`, `record: ${COUNTED_REPOS[1]} has no record yet`]);
  for (const [i, repo] of COUNTED_REPOS.entries()) keepPosthog(db, { ticket: `A-${i}`, run: 'r1', repo, posthog: undefined, now: new Date(T0).toISOString() });
  assert.equal(reportsNow(db), 0);
  assert.deepEqual(reportsLines(db), ['0']);
  assert.match(reportsDetail(db)[0], /^reports: 0 bad reports, 0 mixed groups, 0 silent senders/);
});

test('faults --reports --list on a board with no record prints 2 and the three counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-reports-'));
  open(join(dir, 'b.db')).close();
  writeFileSync(join(dir, 'c.json'), JSON.stringify({ db: 'b.db' }));
  const r = spawnSync(process.execPath, [OF, 'faults', '--reports', '--list', '--config', join(dir, 'c.json')], { encoding: 'utf8' });
  assert.match(r.stdout, /^2\n/);
  assert.match(r.stdout, /reports: 0 bad reports, 0 mixed groups, 0 silent senders in the newest record of each repository/);
});
