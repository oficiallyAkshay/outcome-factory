// The filing door refuses a plan that cannot run (a work stream that is off), the live check judges fates against the outcomes open
// when an outcome was filed, the draft check reads fates by the same rule, and `outcome-factory file` waits for a restarting engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { claim, release } from '../src/claim.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { draftProblems } from '../scripts/check-filing.mjs';

const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
const lanes = [{ id: 'of', key: 'repo', values: ['r'], slots: 1, mode: 'live' }, { id: 'dark', key: 'repo', values: ['q'], slots: 1, mode: 'off' }, { id: 'rest', catchAll: true, slots: 1 }];
const auth = { authorization: 'Bearer made-up', 'content-type': 'application/json' };
const plan = (key, repo = 'r', extra = {}) => ({
  key, outcome: { title: `Parent: outcome ${key}`, goal: 'A session files a whole outcome in one step.', lines: [{ title: 'One command files', detail: 'The command files every ticket.' }],
    reasons: [{ line: 1, reason: 'A test of the route shows it.' }], ...extra.outcome },
  tickets: [{ key: 'route', title: `Add the route ${key}`, body: 'Add the route.', done: ['The route files a plan, with a test.'], repo, line: 1 }], fates: [], ...extra.top,
});

async function engine(seed = () => {}) {
  const db = open();
  seed(db);
  const srv = createApi(db, { tracker: local({ db }), agent: { complete: async () => JSON.stringify({ same: false, why: 'A test read: two faults.' }) }, lanes, repos: { r: {}, q: {} }, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const get = async p => (await fetch(`${base}${p}`, { headers: auth })).json();
  const send = async p => { const r = await fetch(`${base}/api/filing`, { method: 'POST', headers: auth, body: JSON.stringify(p) }); return { ...(await r.json()), http: r.status }; };
  return { db, srv, base, get, send };
}

test('a plan that names a work stream that is off writes nothing, and the refusal names the live streams', async () => {
  const { db, srv, send } = await engine();
  try {
    const before = db.tickets().length;
    const r = await send(plan('dark', 'q'));
    assert.equal(r.http, 422);
    assert.deepEqual(r.faults.map(f => f.rule), ['stream-off']);
    assert.match(r.faults[0].text, /work stream dark is off/);
    assert.match(r.faults[0].text, /Live work streams: of\./);
    assert.equal(db.tickets().length, before, 'nothing is written');
    const named = await send(plan('dark-named', 'r', { outcome: { stream: 'dark' } }));
    assert.equal(named.http, 422, 'a named stream that is off is refused too');
    const on = await send(plan('dark', 'q', { top: { allowOff: true } }));
    assert.equal(on.http, 200, JSON.stringify(on.faults));
    assert.ok(on.notes.some(n => n.rule === 'stream-off'), 'filed there on purpose, with its note');
  } finally { srv.close(); }
});

test('an outcome that passes the live check still passes after another outcome is filed in the same stream', async () => {
  const { srv, get, send } = await engine();
  try {
    const a = await send(plan('first'));
    assert.equal(a.http, 200, JSON.stringify(a.faults));
    const fates = async id => (await get(`/api/filing/check/${id}`)).faults.filter(f => /^fate/.test(f.rule));
    assert.deepEqual(await fates(a.receipt.outcome), []);
    const b = await send(plan('second'));
    assert.equal(b.http, 200, JSON.stringify(b.faults));
    assert.deepEqual(await fates(a.receipt.outcome), [], 'the earlier outcome needs no fate for the later one');
    assert.deepEqual(await fates(b.receipt.outcome), [], 'the later one names the earlier');
  } finally { srv.close(); }
});

test('a draft that passes the draft check has no fate fault in the live check, and a draft with no fate row is refused by the same rule', async () => {
  const { db, srv, get, send } = await engine(db => db.upsertTicket({ id: 'O-9', source: 't', title: 'Parent: other work', body: '## Done when\n\n- Other work done\n      It is done.\n', job: 'review', intent: 'open', labels: ['stream:of'], repo: 'r' }));
  try {
    const live = await get('/api/filing');
    assert.deepEqual(live.open.map(o => [o.id, o.stream]), [['O-9', 'of']]);
    const base = '## Done when\n\n- One command files\n      The command files every ticket, repo:r.\n\n```reasons\n[{ "line": 1, "reason": "A test shows it." }]\n```\n';
    assert.match(draftProblems(base, live).join('\n'), /fate: O-9 "Parent: other work" is open in this work stream and has no fate/);
    const withRow = `${base}\n## Other outcomes\n\n- O-9: keep\n`;
    assert.deepEqual(draftProblems(withRow, live), []);
    assert.deepEqual(draftProblems('## Done when\n\n- One command files\n      It files, repo:q.\n\n```reasons\n[{ "line": 1, "reason": "A test." }]\n```\n', live).filter(p => /fate/.test(p)), [], 'a draft in another stream owes no fate for O-9');
    // The filed outcome, with the same row, passes the live check's fates.
    const r = await send(plan('drafted', 'r', { top: { fates: [{ outcome: 'O-9', fate: 'keep' }] } }));
    assert.deepEqual((await get(`/api/filing/check/${r.receipt.outcome}`)).faults.filter(f => /^fate/.test(f.rule)), []);
    void db;
  } finally { srv.close(); }
});

test('outcome-factory file waits while no engine serves, files once the engine starts, and a second run files nothing new', async () => {
  const { db, srv } = await engine();
  const home = mkdtempSync(join(tmpdir(), 'of-wait-'));
  try {
    const file = join(home, 'plan.json');
    writeFileSync(file, JSON.stringify(plan('restart')));
    const env = { ...process.env, OF_HOME: home, OF_FILE_POLL_MS: '100', OF_FILE_WAIT_MS: '60000' };
    const run = promisify(execFile)(process.execPath, ['--no-warnings', bin, 'file', file], { env });
    // Claim only once the command has said it waits: on a slow machine it can start later than any fixed pause.
    await new Promise(ok => { let seen = ''; run.child.stderr.on('data', d => { seen += d; if (seen.includes('no engine serves now')) ok(); }); });
    assert.equal(db.tickets().length, 0, 'nothing is filed while no engine serves');
    claim({ home, port: srv.address().port, version: 'test', token: 'made-up' });
    const { stdout, stderr } = await run;
    assert.match(stderr, /^no engine serves now: waiting up to 1 minutes/m);
    assert.equal(stderr.trim().split('\n').length, 1, 'one line');
    assert.match(stdout, /^done  outcome /m);
    const count = db.tickets().length;
    assert.ok(count > 0);
    await promisify(execFile)(process.execPath, ['--no-warnings', bin, 'file', file], { env });
    assert.equal(db.tickets().length, count, 'the same plan files once');
  } finally { release({ home }); srv.close(); }
});
