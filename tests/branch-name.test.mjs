import test from 'node:test';
import assert from 'node:assert/strict';
import { branchFor, ticketBranch } from '../adapters/agent/worktree.mjs';
import { ticketOf } from '../adapters/github.mjs';
import { ticketOfPull, } from '../src/pull-record.mjs';
import { recordPull } from '../src/pull-record.mjs';

test('the engine branch holds no ticket number and is the same each time', () => {
  const b = branchFor('ABC-123');
  assert.match(b, /^of\/b-[0-9a-f]{12}$/);
  assert.equal(b, branchFor('ABC-123'));
  assert.notEqual(b, branchFor('ABC-124'));
  assert.doesNotMatch(b, /abc|123/i);
  assert.equal(branchFor('ABC-123', 'x/').startsWith('x/b-'), true);
});

test('a review branch still names its ticket', () => {
  assert.equal(ticketBranch('ABC-123', 'review/'), 'review/ABC-123');
});

test('a hashed branch reaches its ticket only through the record; an old branch still reads by name', () => {
  const kv = new Map();
  const db = { kv: (k, v) => (v === undefined ? kv.get(k) ?? null : kv.set(k, v)) };
  const b = branchFor('ABC-123');
  assert.equal(ticketOf('of/')(b), null);
  assert.equal(ticketOf('of/')('of/ABC-9'), 'ABC-9');
  recordPull(db, { ticket: 'ABC-123', repo: 'o/r', branch: b, number: 7 });
  assert.equal(ticketOfPull(db)(b, 'canary 1', { repo: 'o/r', number: 7 }), 'ABC-123');
});

test('a branch an older engine named for its ticket carries its work to the new name', async () => {
  const { mkdtempSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path'), { execFileSync } = await import('node:child_process');
  const { worktrees } = await import('../adapters/agent/worktree.mjs');
  const mail = ['t', 'example.invalid'].join('@');
  const d = mkdtempSync(join(tmpdir(), 'of-bn-')), repo = join(d, 'repo');
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', `user.email=${mail}`, '-C', repo, ...a], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('commit', '-q', '--allow-empty', '-m', 'one');
  git('checkout', '-q', '-b', 'of/T-1'); git('commit', '-q', '--allow-empty', '-m', 'old work'); git('checkout', '-q', 'main');
  const wt = worktrees({ repo, dir: join(d, 'wt'), base: 'main' });
  const path = await wt.open('T-1#1', 'T-1');
  assert.equal(git('-C', path, 'branch', '--show-current'), branchFor('T-1'));
  assert.equal(git('-C', path, 'log', '-1', '--format=%s'), 'old work');
});
