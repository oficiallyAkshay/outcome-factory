import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pullHome } from '../src/pr-home.mjs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const SWITCH = Date.parse('2026-12-20T00:00:00Z');
const repo = { github: 'o/new', archive: { github: 'o/old', switched: '2026-12-20T00:00:00Z' } };

test('a number opened before the switch belongs to the archive, a later one to the repository', () => {
  assert.equal(pullHome(repo, SWITCH - 1), 'o/old');
  assert.equal(pullHome(repo, SWITCH), 'o/new');
  assert.equal(pullHome(repo, SWITCH + 1), 'o/new');
});

test('a repository with no archive reads as before', () => {
  assert.equal(pullHome({ github: 'o/new' }, 1), 'o/new');
  assert.equal(pullHome({ github: 'o/new', archive: { github: 'o/old' } }, 1), 'o/new');
  assert.equal(pullHome(repo, null), 'o/new');
});

test('the engine reads a stored number in the archive or the repository by when its run opened it; the ci route asks the same way', async () => {
  const { buildEngine } = await import('../src/engine.mjs');
  const db = open(':memory:');
  const cfg = { adapters: { agent: {}, accounts: [], repos: { r: { github: 'o/new', path: process.cwd(), archive: { github: 'o/old', switched: SWITCH } } } }, runbooks: {}, workflows: {}, base: process.cwd() };
  const { adapters } = await buildEngine(cfg, { db });
  db.upsertTicket({ id: 'T-1', source: 't', rank: 1, repo: 'r' });
  db.upsertTicket({ id: 'T-2', source: 't', rank: 1, repo: 'r' });
  db.startRun({ id: 'old', ticket: 'T-1', job: 'build' });
  db.startRun({ id: 'new', ticket: 'T-2', job: 'build' });
  db.setPr('old', 5); db.setPr('new', 5);
  db.meta('prat:old', SWITCH - 1000); db.meta('prat:new', SWITCH + 1000);
  assert.equal(adapters.githubFor(db.ticket('T-1'), 'old').slug, 'o/old');
  assert.equal(adapters.githubFor(db.ticket('T-2'), 'new').slug, 'o/new');
  assert.equal(adapters.githubFor(db.ticket('T-2')).slug, 'o/new');
  const githubFor = (t, run) => ({ view: async n => ({ state: 'MERGED', url: `${adapters.githubFor(t, run).slug}#${n}`, statusCheckRollup: [] }) });
  const srv = createApi(db, { githubFor }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const read = async id => { await fetch(`${base}/api/tickets/${id}/ci`); await new Promise(ok => setTimeout(ok, 50)); return (await (await fetch(`${base}/api/tickets/${id}/ci`)).json()).url; }; // the first read starts the fill, the second has it
  assert.equal(await read('T-1'), 'o/old#5');
  assert.equal(await read('T-2'), 'o/new#5');
  srv.close();
});

test('with no archive named a repository reads its own number as before', async () => {
  const { buildEngine } = await import('../src/engine.mjs');
  const db = open(':memory:');
  const cfg = { adapters: { agent: {}, accounts: [], repos: { r: { github: 'o/new', path: process.cwd() } } }, runbooks: {}, workflows: {}, base: process.cwd() };
  const { adapters } = await buildEngine(cfg, { db });
  db.upsertTicket({ id: 'T-1', source: 't', rank: 1, repo: 'r' });
  db.startRun({ id: 'a', ticket: 'T-1', job: 'build' });
  db.setPr('a', 5);
  assert.equal(adapters.githubFor(db.ticket('T-1'), 'a').slug, 'o/new');
});
