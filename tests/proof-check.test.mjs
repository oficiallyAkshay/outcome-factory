// The proof check (`outcome-factory proof audit`, src/proof-check.mjs): every proof of every open outcome is checked read only, one
// fault each (outcome, line, fault, fix), and the fault count is the last line. Each fault kind has a case, and a clean store counts 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { writeProofs } from '../src/proof-write.mjs';
import { ENGINE_MACHINE } from '../src/proof-typed.mjs';
import { auditProofs, auditLines, reachOf } from '../src/proof-check.mjs';

const BODY = '## Done when\n- Page is live [page-live]\n- Release follows [release-follows]\n- Ship the editor';
const page = { target: 'yes', window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'web-page', url: 'https://example.test/', read: 'the title', select: 'field:count' }, readOn: 'anywhere' };
const chained = { target: 'yes', window: null, trigger: { type: 'event', event: 'proof-met', line: 'page-live' }, source: { type: 'board-query', query: 'release done', select: 'field:count' }, readOn: 'anywhere' };

function clean() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, title: 'Goal', body: BODY });
  writeProofs(db, 'G', [{ line: 1, proof: page }, { line: 2, proof: chained }]);
  db.upsertTicket({ id: 'B', source: 's', parent: 'G', job: 'build', intent: 'open', title: 'Build', line: 1 });
  db.markLine('G', 1, { state: 'locked', reason: 'waits', lock: 1 });
  return db;
}
const kinds = faults => faults.map(f => `${f.outcome} ${f.line ?? '-'} ${f.fault}`);

test('a clean store counts 0 faults, and the check writes nothing and starts nothing', async () => {
  const db = clean(), before = db.lines('G').map(l => JSON.stringify(l)), reached = [];
  const faults = await auditProofs(db, { reach: async p => { reached.push(p.source.type); return null; } });
  assert.deepEqual(faults, []);
  assert.deepEqual(auditLines(faults), ['0'], 'the last line is the fault count');
  assert.deepEqual(reached.sort(), ['board-query', 'web-page'], 'each typed proof is reached');
  assert.deepEqual(db.lines('G').map(l => JSON.stringify(l)), before);
  assert.deepEqual(db.openRuns(), []);
  assert.deepEqual(db.pendingEvents(), []);
});

test('each fault kind is found, with one line each and the count last', async () => {
  const db = open(':memory:');
  // Field faults, a machine not in the settings, an event the engine does not hear, chains that name nothing, and a wrong lock.
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, title: 'Goal', body: '## Done when\n- Line one [line-one]\n- Line two [line-two]\n- Line three [line-three]\n- Line four [line-four]\n- Line five [line-five]\n- Line six [line-six]' });
  db.setTypedProof('G', 1, { ...page, window: { count: 1, unit: 'days' } });
  db.setTypedProof('G', 2, { ...page, source: { type: 'file', path: '/tmp/x', read: 'size', select: 'field:count' }, readOn: 'build-mac' });
  db.setTypedProof('G', 3, { ...page, trigger: { type: 'event', event: 'moon-rise' } });
  db.setTypedProof('G', 4, { ...chained, trigger: { type: 'event', event: 'proof-met', line: 'nope' } });
  db.setTypedProof('G', 5, { ...chained, trigger: { type: 'event', event: 'proof-met', line: 'line-six' } });
  db.markLine('G', 5, { state: 'locked', reason: 'waits', lock: 2 });
  // Unreachable: the source does not answer.
  db.upsertTicket({ id: 'R', source: 's', job: 'review', intent: 'open', title: 'Reach', body: '## Done when\n- Up' });
  writeProofs(db, 'R', [{ line: 1, proof: page }]);
  // A closed outcome is not checked.
  db.upsertTicket({ id: 'X', source: 's', job: 'review', intent: 'closed', title: 'Closed', body: '## Done when\n- Gone' });
  db.setTypedProof('X', 1, { ...page, window: { count: 1, unit: 'days' } });
  const reach = async p => (p.source.url === page.source.url ? 'https://example.test/ answered 503' : null);
  const faults = await auditProofs(db, { machines: ['dev-mac'], reach });
  const got = kinds(faults);
  const want = [
    [/^G 1 window\.reason: missing/, 'field'],
    [/^G 2 readOn: "build-mac" is not a machine of the engine's settings: engine Mac, dev-mac$/, 'machine'],
    [/^G 3 trigger\.event: "moon-rise" is not one of/, 'event'],
    [/^G 4 the chained proof names line "nope", which is not a line of this outcome$/, 'chain to nothing'],
    [/^G 5 the chained proof names line 6, which has no proof$/, 'chain to no proof'],
    [/^G 5 the lock says 2 open build tickets under the line, but 0 are open$/, 'lock'],
    [/^R 1 the source cannot be reached: https:\/\/example\.test\/ answered 503$/, 'reach'],
  ];
  for (const [re, kind] of want) assert.ok(got.some(g => re.test(g)), `no ${kind} fault in:\n${got.join('\n')}`);
  assert.ok(!got.some(g => g.startsWith('X ')), 'a closed outcome is not checked');
  assert.ok(faults.every(f => f.fix), 'each fault names its fix');
  const lines = auditLines(faults);
  assert.equal(lines.at(-1), String(faults.length), 'the last line is the fault count');
  assert.match(lines.find(l => l.startsWith('G\tline 2')), /^G\tline 2\treadOn: .*\tfix: add "build-mac" to filing\.machines/);
});

test('the Mac the engine runs on is a named machine with no machines in the settings, and any other name is a fault', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, title: 'Goal', body: '## Done when\n- Log\n- Size' });
  const file = { ...page, source: { type: 'file', path: '/tmp/x', read: 'size', select: 'field:count' } };
  writeProofs(db, 'G', [{ line: 1, proof: { ...file, readOn: ENGINE_MACHINE } }, { line: 2, proof: { ...file, readOn: 'dev-mac' } }]);
  assert.equal(ENGINE_MACHINE, 'engine Mac');
  for (const machines of [undefined, []]) assert.deepEqual(kinds(await auditProofs(db, { machines })), ['G 2 readOn: "dev-mac" is not a machine of the engine\'s settings: engine Mac']);
  assert.deepEqual(kinds(await auditProofs(db, { machines: ['dev-mac'] })), [], 'a machine of the settings is taken beside it');
});

test('reachOf reads each source type from this machine, read only', async () => {
  const fetch = async url => ({ status: url.includes('down') ? 503 : url.includes('unpublished') ? 404 : 200 });
  const files = new Set(['/srv/u/log.txt', '/usr/bin/df']), exists = p => files.has(p);
  const gh = async path => (['repos/me/secret', 'users/ghost-user'].includes(path) ? 'HTTP 404' : null);
  const reach = reachOf({ repos: { web: { github: 'me/web' } }, fetch, exists, gh, path: '/usr/bin', home: '/srv/u' });
  const p = source => ({ source });
  assert.equal(await reach(p({ type: 'web-page', url: 'https://up.test/' })), null);
  assert.equal(await reach(p({ type: 'web-page', url: 'https://unpublished.test/pkg' })), null, 'a 404 from a host that answers is the page\'s no reading, not a fault');
  assert.equal(await reach(p({ type: 'web-page', url: 'https://down.test/' })), 'https://down.test/ answered 503');
  assert.equal(await reach(p({ type: 'file', path: '~/log.txt' })), null);
  assert.equal(await reach(p({ type: 'file', path: '/nope' })), 'no file at /nope');
  assert.equal(await reach(p({ type: 'command', command: 'df -h /' })), null);
  assert.equal(await reach(p({ type: 'command', command: 'nosuch --x' })), 'the command nosuch is not on this machine');
  assert.equal(await reach(p({ type: 'command', command: 'k=$(df -h /) && echo $k' })), null, 'an assignment from a command reads the program inside the brackets');
  assert.equal(await reach(p({ type: 'command', command: 'k=$(gh api x)' })), 'the command gh is not on this machine');
  assert.equal(await reach(p({ type: 'command', command: 'A=1 B="x y" df' })), null);
  assert.equal(await reach(p({ type: 'command', command: 'A=1' })), null, 'no program to name is no fault');
  assert.equal(await reach(p({ type: 'pull-request', repo: 'web', number: 1 })), null);
  assert.equal(await reach(p({ type: 'ci-check', repo: 'me/secret', workflow: 'ci', branch: 'main' })), 'the repository me/secret cannot be read: HTTP 404');
  assert.match(await reach(p({ type: 'github-query', repo: 'nameless', query: 'q' })), /not one of the engine's repositories/);
  assert.equal(await reach(p({ type: 'github-query', owner: 'someone', query: 'is:pr user:someone' })), null, 'an owner scope is read as a user or organisation');
  assert.equal(await reach(p({ type: 'github-query', owner: 'ghost-user', query: 'q' })), 'the owner ghost-user cannot be read: HTTP 404');
  assert.equal(await reach(p({ type: 'metric', provider: 'posthog', name: 'x' })), null);
  const boom = reachOf({ fetch: async () => { throw new Error('getaddrinfo ENOTFOUND gone.test'); } });
  assert.equal(await boom(p({ type: 'web-page', url: 'https://gone.test/' })), 'getaddrinfo ENOTFOUND gone.test');
});

test('outcome-factory proof audit prints the faults and the count as its last line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-proof-audit-'));
  try {
    const config = join(dir, 'outcome-factory.json');
    writeFileSync(config, JSON.stringify({ db: 'work.db', lanes: [{ id: 'main', catchAll: true, slots: 1 }], adapters: { tracker: { kind: 'local' } } }));
    const db = open(join(dir, 'work.db'));
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, title: 'Goal', body: '## Done when\n- Merged\n- Released' });
    db.setTypedProof('G', 1, { ...page, window: { count: 1, unit: 'days' } });
    db.setTypedProof('G', 2, { ...page, trigger: { type: 'event', event: 'moon-rise' } });
    db.close();
    const env = { ...process.env, HOME: join(dir, 'home'), OF_HOME: join(dir, 'home') };
    const out = execFileSync(process.execPath, [fileURLToPath(new URL('../bin/of.mjs', import.meta.url)), 'proof', 'audit', '--config', config], { env, encoding: 'utf8', stdio: 'pipe' }).trim().split('\n');
    assert.equal(out.at(-1), '2');
    assert.match(out[0], /^G\tline 1\twindow\.reason: missing.*\tfix: /);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a github-query proof scoped by an owner is written and audited with no fault; an unknown bare repository name is still refused', async () => {
  const db = open(':memory:'), repos = ['web'];
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, title: 'Goal', body: '## Done when\n- Merged count [merged]\n- Owned repo [owned]' });
  const q = source => ({ target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger: { type: 'clock', every: 1, unit: 'days' }, source: { type: 'github-query', query: 'is:pr is:merged', ...source, select: 'field:count' }, readOn: 'anywhere' });
  writeProofs(db, 'G', [{ line: 1, proof: q({ owner: 'someone' }) }, { line: 2, proof: q({ repo: 'someone/app' }) }], { repos });
  const gh = async () => null, reach = reachOf({ repos: { web: { github: 'me/web' } }, gh });
  assert.deepEqual(await auditProofs(db, { repos, reach }), []);
  assert.throws(() => writeProofs(db, 'G', [{ line: 2, proof: q({ repo: 'someone' }) }], { repos }), /source\.repo: "someone" is not one of the engine's repositories/);
  db.setTypedProof('G', 2, q({ repo: 'someone' }));
  assert.match(kinds(await auditProofs(db, { repos, reach })).join('\n'), /^G 2 source\.repo: "someone" is not one of the engine's repositories/);
});
