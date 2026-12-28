// The stale pass lists and merges only pull requests whose head is a branch of this repository, never a fork's of the same name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { landStale } from '../src/stale-prs.mjs';
import { github } from '../adapters/github.mjs';

const H = 3600_000, NOW = 100 * H, SHA = 'a'.repeat(40);
const pull = (number, headRepo) => ({ number, created_at: new Date(NOW - 2 * H).toISOString(), head: { ref: `of/T-${number}`, sha: SHA, repo: headRepo && { full_name: headRepo } }, base: { ref: 'main', repo: { full_name: 'o/r' } } });

test('a fork pull request on a branch named like an engine branch is never listed or merged', async () => {
  const kernel = { gh: async args => JSON.stringify(args[0] === 'api' && /pulls\?state=open/.test(args[1]) ? [pull(1, 'o/r'), pull(2, 'outsider/r'), pull(3, null)] : []) };
  const g = github({ repo: 'o/r', run: async () => '', kernel, base: 'main' });
  const listed = await g.openPrsAged('of/');
  assert.deepEqual(listed.map(p => p.number), [1]);

  const db = open(':memory:');
  for (const id of ['T-1', 'T-2', 'T-3']) db.upsertTicket({ id, source: 'tracker', job: 'build', intent: 'open' });
  const merged = [], seen = [];
  const hub = { openPrsAged: () => g.openPrsAged('of/'), async pr(n) { seen.push(n); return { state: 'open', head: SHA, checks: { failing: [], pending: [] } }; }, async mergePr(n) { merged.push(n); } };
  await landStale(db, [hub], { now: () => NOW });
  assert.deepEqual(seen.filter(n => n !== 1), []);
  assert.deepEqual(merged.filter(n => n !== 1), []);
});
