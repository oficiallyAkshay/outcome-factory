// How many writes GitHub refused in the last hours (src/limit-refused.mjs; outcome-factory status --github-limit refused).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { githubRefused } from '../src/limit-refused.mjs';
import { auditWrites, LOG } from '../src/write-audit.mjs';

const MIN = 60_000, HOUR = 60 * MIN;
const mk = () => { let t = 1_000_000_000_000; const db = open(':memory:', { now: () => t }); return { db, at: ms => { t += ms; }, now: () => t }; };
const hub = shown => ({ slug: 'acme/app', recentWrites: async since => shown.filter(w => w.at > since) });
// 6 hours of hourly passes, then `opened` new pull requests opened inside them.
async function fixture({ opened = 4, refusals = 3, shown = () => [] } = {}) {
  const f = mk();
  for (let i = 0; i < opened; i++) { f.db.limitAsk('github', 'pr.new', `r${i}`, f.now()); f.db.limitOpened('github', 'pr.new', `r${i}`); }
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  for (let h = 0; h < 7; h++) { f.at(HOUR); await auditWrites({ db: f.db, hubs: [hub(shown(f))], now: f.now() }); }
  for (const k of ['pr.new', 'comment', 'api.post'].slice(0, refusals)) f.db.limitLog('github', k, 'refusal');
  return f;
}
const count = f => githubRefused(f.db, { hours: 6, least: 4, now: f.now() }).count;

test('a record with refusals prints their count, of every kind of write; a clean full record prints 0', async () => {
  const f = await fixture();
  // the audit began 7 hours ago and the 4 pull requests were opened then: move them inside the window
  f.db.raw.prepare('UPDATE limiter_asks SET asked=?, opened=?').run(f.now() - 2 * HOUR, f.now() - 2 * HOUR);
  assert.equal(count(f), 3);
  const clean = await fixture({ refusals: 0 });
  clean.db.raw.prepare('UPDATE limiter_asks SET asked=?, opened=?').run(clean.now() - 2 * HOUR, clean.now() - 2 * HOUR);
  assert.equal(count(clean), 0);
});

test('it prints 999 for each gap: too few pull requests, no hourly record, a stale one, a write with no turn, a turn before the first ask', async () => {
  const f = await fixture(); const inside = ff => ff.db.raw.prepare('UPDATE limiter_asks SET asked=?, opened=?').run(ff.now() - 2 * HOUR, ff.now() - 2 * HOUR);
  inside(f);
  assert.equal(githubRefused(f.db, { hours: 6, least: 5, now: f.now() }).count, 999, 'fewer pull requests than --least');
  f.db.kv(LOG, '[]'); assert.equal(count(f), 999, 'no hourly comparison on record');
  const stale = await fixture(); inside(stale); stale.at(5 * HOUR); assert.equal(count(stale), 999, 'the last comparison is older than 2 hours');
  const bypass = await fixture({ shown: ff => [{ type: 'pr', id: 1, at: ff.now() - 10 * MIN, mark: 'branch of/x' }] }); inside(bypass);
  assert.equal(count(bypass), 999, 'a write took no turn, so the limiter record is short');
  const early = await fixture(); inside(early); early.db.raw.prepare('INSERT INTO limiter_log (service,kind,event,at) VALUES (?,?,?,?)').run('github', 'pr.new', 'turn', early.now() - 3 * HOUR - 1);
  early.db.raw.prepare('UPDATE limiter_asks SET asked=?').run(early.now() - 2 * HOUR); assert.equal(count(early), 999, 'a turn from before the first ask');
  const failing = mk(); failing.db.kv(LOG, 'not json'); assert.equal(githubRefused(failing.db, { least: 0, now: failing.now() }).count, 999, 'unreadable record');
});

test('the command prints one number', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..'), dir = mkdtempSync(join(tmpdir(), 'of-'));
  try {
    cpSync(join(root, 'template'), dir, { recursive: true }); mkdirSync(join(dir, 'state'), { recursive: true });
    const now = Date.now(); let t = now - 8 * HOUR;
    const db = open(join(dir, 'state/work.db'), { now: () => t });
    for (let h = 0; h < 9; h++) { await auditWrites({ db, hubs: [hub([])], now: t }); t += HOUR; }
    t = now - 2 * HOUR; for (let i = 0; i < 4; i++) { db.limitAsk('github', 'pr.new', `r${i}`, t); db.limitOpened('github', 'pr.new', `r${i}`); }
    t = now - HOUR; db.limitLog('github', 'pr.new', 'refusal'); db.limitLog('github', 'comment', 'refusal');
    t = now; db.raw.close();
    const run = (...a) => execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'status', ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home') } }).trim();
    assert.equal(run('--github-limit', 'refused', '--hours', '6', '--least', '4'), '2');
    assert.equal(run('--github-limit', 'refused', '--hours', '6', '--least', '5'), '999');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
