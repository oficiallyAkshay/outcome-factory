// The lender of pool tokens (adapters/github.mjs): one request at a time, "no room until T" apart from a pool command that failed,
// and a refused token dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lender } from '../adapters/github.mjs';

function pool(answer) {
  let t = Date.parse('2026-01-01T10:00:00Z'), asked = 0;
  const run = async () => { asked++; await new Promise(r => setImmediate(r)); const got = answer(asked, t); if (got instanceof Error) throw got; return typeof got === 'string' ? got : JSON.stringify(got); };
  const lent = lender({ lend: ['poolshark', 'lend', 'reads'], run, now: () => t });
  return { lent, asked: () => asked, now: () => t, advance: ms => { t += ms; } };
}
const lease = (n, t) => ({ secret: `token-${n}`, lease: `L${n}`, lease_ends_at: new Date(t + 3_600_000).toISOString() });

test('reads that ask at once share one lend', async () => {
  const p = pool(lease);
  const got = await Promise.all(Array.from({ length: 20 }, () => p.lent()));
  assert.equal(p.asked(), 1);
  assert.equal(new Set(got).size, 1);
});

test('a pool with no room answers null and says until when, and is not asked again before then', async () => {
  for (const reply of [t => ({ reset_at: new Date(t + 600_000).toISOString() }), t => Object.assign(new Error('gh exited 3'), { out: JSON.stringify({ reset_at: new Date(t + 600_000).toISOString() }) })]) {
    const p = pool((n, t) => (n === 1 ? reply(t) : lease(n, t)));
    assert.equal(await p.lent(), null);
    assert.equal(p.lent.until, p.now() + 600_000);
    assert.equal(await p.lent(), null);
    assert.equal(p.asked(), 1);
    p.advance(600_000);
    assert.equal((await p.lent()).token, 'token-2');
    assert.equal(p.lent.until, 0);
  }
});

test('a pool that says on stderr alone that every app is spent has no room until that time', async () => {
  const until = Date.parse('2026-01-01T10:10:00Z');
  const p = pool((n, t) => (n === 1 ? Object.assign(new Error('node exited 3'), { code: 3, out: '', err: `[poolshark] no app can lend in reads: every app is spent until ${new Date(until).toISOString()} (until_epoch=${until / 1000})\n` }) : lease(n, t)));
  assert.equal(await p.lent(), null);
  assert.equal(p.lent.until, until);
  p.advance(600_000);
  assert.equal((await p.lent()).token, 'token-2');
});

test('a pool command that failed throws a transient error that names the command, and never repeats its output', async () => {
  for (const bad of [Object.assign(new Error('spawn poolshark ENOENT'), { code: 'ENOENT' }), 'secret-token not json', { secret: 'secret-token' }]) {
    const p = pool(() => bad);
    const check = e => e.kind === 'transient' && e.github === true && e.retryAt === p.now() + 60_000 && !e.rateLimited && /poolshark lend reads/.test(e.message) && !/secret-token/.test(e.message);
    await assert.rejects(p.lent(), check);
    await assert.rejects(p.lent(), check);
    assert.equal(p.asked(), 1, 'the pause holds');
  }
});

test('a refused token is dropped with no pause, and only when it is still the one in hand', async () => {
  const p = pool(lease);
  const first = await p.lent();
  p.lent.dead(first.token);
  const second = await p.lent();
  assert.equal(second.token, 'token-2');
  p.lent.dead(first.token);
  assert.equal(await p.lent(), second);
  second.dead();
  assert.equal((await p.lent()).token, 'token-3');
});

test('a pool command that exits 3 with no answer means no room: null for a minute, not a failure', async () => {
  const p = pool((n, t) => (n === 1 ? Object.assign(new Error('gh exited 3'), { code: 3, out: '' }) : lease(n, t)));
  assert.equal(await p.lent(), null);
  assert.equal(p.lent.until, p.now() + 60_000);
  assert.equal(await p.lent(), null);
  assert.equal(p.asked(), 1);
  p.advance(60_000);
  assert.equal((await p.lent()).token, 'token-2');
});
