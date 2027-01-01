// The work database: migrations, indexes, the atomic claim, event retention, and plan() speed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open, snapshots, SCHEMA_VERSION } from '../src/db.mjs';
import { plan } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { v030 } from './fixtures/v030-db.mjs';
import { v035 } from './fixtures/v035-db.mjs';

const DAY = 86_400_000;
const tmp = () => mkdtempSync(join(tmpdir(), 'of-db-'));
const version = db => Number(db.raw.prepare(`SELECT value FROM meta WHERE key='version'`).get().value);
const T = (id, o = {}) => ({ id, source: 'test', job: 'build', outcome: 'a', ...o });

test('a new database records the latest schema version in meta', () => {
  const db = open();
  assert.ok(SCHEMA_VERSION >= 2);
  assert.equal(version(db), SCHEMA_VERSION);
});

test('a v0.1 database without meta migrates up and keeps its rows', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'old.db');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE tickets (id TEXT PRIMARY KEY, source TEXT NOT NULL, outcome TEXT, title TEXT,
      parent TEXT, blockers TEXT NOT NULL DEFAULT '[]', rank REAL NOT NULL DEFAULT 0, stage TEXT NOT NULL DEFAULT 'new',
      lane TEXT, job TEXT, updated INTEGER NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY, ticket TEXT NOT NULL, job TEXT NOT NULL, lane TEXT,
      state TEXT NOT NULL, claim_until INTEGER, started INTEGER NOT NULL, ended INTEGER);
      INSERT INTO tickets (id,source,updated) VALUES ('kept','test',1);
      INSERT INTO runs (id,ticket,job,state,started) VALUES ('r1','kept','build','running',1);`);
    old.close();
    const db = open(path);
    assert.equal(version(db), SCHEMA_VERSION);
    assert.equal(db.ticket('kept').source, 'test');
    assert.equal(db.run('r1').owner, null);
    db.close();
    // Opening again runs nothing twice.
    const again = open(path);
    assert.equal(version(again), SCHEMA_VERSION);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a database from a newer engine is refused', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'new.db');
    open(path).close();
    const raw = new DatabaseSync(path);
    raw.prepare(`UPDATE meta SET value=? WHERE key='version'`).run(String(SCHEMA_VERSION + 1));
    raw.close();
    assert.throws(() => open(path), /newer/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('every hot query uses an index', () => {
  const db = open();
  const usesIndex = (sql, ...a) => {
    const detail = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...a).map(r => r.detail).join(' | ');
    assert.match(detail, /USING (COVERING )?INDEX/, `${sql} -> ${detail}`);
  };
  usesIndex(`SELECT * FROM runs WHERE state='running'`);
  usesIndex(`SELECT * FROM runs WHERE state='running' AND claim_until < ?`, 1);
  usesIndex(`SELECT * FROM runs WHERE ticket=?`, 'a');
  usesIndex(`SELECT * FROM events WHERE handled=0 ORDER BY at, rowid`);
  usesIndex(`DELETE FROM events WHERE handled=1 AND at < ?`, 1);
  usesIndex(`SELECT * FROM entries WHERE ticket=? AND kind=? ORDER BY at, rowid`, 'a', 'question');
});

test('a claim is a compare-and-set: a live claim of another owner wins', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'a', source: 'test', job: 'build', outcome: 'x' });
  db.startRun({ id: 'r', ticket: 'a', job: 'build', ttl: 100 });
  assert.equal(db.claim('r', { owner: 'p2', ttl: 100 }), false, 'live claim holds');
  t = 1200;
  assert.equal(db.claim('r', { owner: 'p2', ttl: 100 }), true, 'expired claim is taken');
  assert.equal(db.run('r').owner, 'p2');
  assert.equal(db.claim('r', { owner: 'p1', ttl: 100 }), false);
  assert.equal(db.claim('r', { owner: 'p2', ttl: 100 }), true, 'the owner renews its own claim');
  db.moveRun('r', ['running','waiting'], 'done');
  assert.equal(db.claim('r', { owner: 'p1' }), false, 'an ended run is not claimed');
});

test('two processes never both win the claim on one run', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    // 100 runs is enough overlap for the race; 300 made the loser wait past the 5 s busy timeout on a loaded CI runner.
    const N = 100;
    const db = open(path);
    db.tx(() => { for (let i = 0; i < N; i++) db.upsertTicket({ id: `t${i}`, source: 'test', job: 'build', outcome: 'x' }); for (let i = 0; i < N; i++) db.startRun({ id: `r${i}`, ticket: `t${i}`, job: 'build', ttl: -1 }); });
    db.close();
    const go = Date.now() + 400;
    const child = owner => new Promise((res, rej) => {
      const src = `import { open } from ${JSON.stringify(new URL('../src/db.mjs', import.meta.url).href)};
        const db = open(${JSON.stringify(path)});
        while (Date.now() < ${go});
        let won = 0;
        for (let i = 0; i < ${N}; i++) if (db.claim('r' + i, { owner: '${owner}', ttl: 60000 })) won++;
        db.close(); console.log(won);`;
      const p = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', src]);
      let out = '', err = '';
      p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
      p.on('exit', code => code === 0 ? res(Number(out.trim())) : rej(new Error(err)));
    });
    const [a, b] = await Promise.all([child('A'), child('B')]);
    assert.equal(a + b, N, `A won ${a}, B won ${b}`);
    const check = open(path);
    const owners = check.runs().map(r => r.owner);
    assert.equal(owners.filter(o => o === 'A').length, a);
    assert.equal(owners.filter(o => o === 'B').length, b);
    check.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('events are append only: no delete, no change but the handled flag', () => {
  const db = open(':memory:');
  db.addEvent({ key: 'e1', source: 's', type: 'x', payload: { a: 1 } });
  db.markHandled('e1');
  assert.equal(db.raw.prepare("SELECT handled FROM events WHERE key='e1'").get().handled, 1);
  assert.throws(() => db.raw.prepare("DELETE FROM events WHERE key='e1'").run(), /append only/);
  assert.throws(() => db.raw.prepare("UPDATE events SET payload='{}' WHERE key='e1'").run(), /append only/);
  assert.throws(() => db.raw.prepare("UPDATE events SET at=1 WHERE key='e1'").run(), /append only/);
});

test('plan() over 10,000 tickets with blockers does not read the database once per ticket', () => {
  const db = open();
  const N = 10_000;
  db.tx(() => {
    for (let i = 0; i < N; i++) {
      const blockers = i % 3 === 0 && i > 0 ? [`t${i - 1}`] : i % 7 === 0 && i > 10 ? [`t${i - 10}`, `t${i - 5}`] : [];
      db.upsertTicket(T(`t${i}`, { outcome: i % 2 ? 'a' : 'b', labels: [i % 2 ? 'stream:A' : 'stream:B'], rank: i % 13, blockers, intent: i % 5 === 0 ? 'closed' : 'open' }));
    }
    for (let i = 0; i < 200; i++) db.addEntry({ ticket: `t${i * 17}`, kind: 'question', round: 1, body: { text: 'why' } });
  });
  const lanes = [{ id: 'A', slots: 20, min: 1, rank: 5 }, { id: 'B', slots: 20, rank: 3 }];
  // Count the database reads plan() makes instead of timing it. It reads per candidate it weighs (about 200 here),
  // never per ticket: a lookup per row would make 10,000 or more. A slow shared runner cannot change the count.
  let reads = 0;
  const count = (o, k) => { const f = o[k]; o[k] = (...a) => { reads++; return f.apply(o, a); }; };
  for (const k of Object.keys(db)) if (typeof db[k] === 'function') count(db, k);
  count(db.raw, 'prepare');
  const p = plan(db, layoutOf(lanes, 30, []));
  assert.equal(p.length, 30);
  assert.ok(reads < N / 20, `plan() made ${reads} database reads over ${N} tickets`);
});

test('opening a database waits on a lock another process holds, instead of failing at once', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    const holder = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e',
      `import { DatabaseSync } from 'node:sqlite'; const d = new DatabaseSync(${JSON.stringify(path)}); d.exec('CREATE TABLE x(a); BEGIN EXCLUSIVE; INSERT INTO x VALUES (1)'); console.log('held'); setTimeout(() => { d.exec('COMMIT'); }, 400);`]);
    await new Promise(r => holder.stdout.once('data', r));
    const t0 = Date.now();
    const db = open(path);
    assert.ok(Date.now() - t0 >= 200, 'it waited for the lock');
    db.close();
    await new Promise(r => holder.on('exit', r));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('moveRun moves a run only from the states it names, and sets the claim or the end the new state needs', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'a', source: 'test', job: 'build', outcome: 'x' });
  db.startRun({ id: 'r', ticket: 'a', job: 'build', ttl: 100, owner: 'p1' });
  assert.equal(db.moveRun('r', ['waiting'], 'cancelled'), false, 'a run not in the named state does not move');
  assert.equal(db.run('r').state, 'running');
  assert.equal(db.moveRun('r', ['running'], 'running', { claimUntil: 5000 }), true);
  assert.deepEqual([db.run('r').claim_until, db.run('r').owner], [5000, 'p1'], 'a beat moves the claim and keeps the owner');
  assert.equal(db.moveRun('r', ['running'], 'interrupted'), true);
  assert.deepEqual([db.run('r').claim_until, db.run('r').ended], [null, null]);
  assert.equal(db.moveRun('r', ['interrupted'], 'running', { claimUntil: 9000, owner: 'p2' }), true);
  assert.deepEqual([db.run('r').claim_until, db.run('r').owner], [9000, 'p2']);
  t = 2000;
  assert.equal(db.moveRun('r', ['running', 'cancelling'], 'done'), true);
  assert.deepEqual([db.run('r').state, db.run('r').ended, db.run('r').claim_until], ['done', 2000, null]);
  assert.equal(db.moveRun('r', ['running', 'cancelling'], 'failed'), false, 'an ended run keeps its end state');
});

test('a new database has the intake table, and the cursor reads and writes it', async () => {
  const { cursor } = await import('../src/intake.mjs');
  const db = open();
  assert.ok(db.raw.prepare(`SELECT name FROM sqlite_master WHERE name='intake'`).get());
  cursor(db, 'x', 'y');
  assert.equal(cursor(db, 'x'), 'y');
});

test('migrations give every outcome an order, in the order its tickets came, and no wave', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-mig6-'));
  const file = join(dir, 'w.db');
  v030(file, `INSERT INTO tickets (id, source, updated) VALUES ('XYZ-1', 't', 5);
    INSERT INTO tickets (id, source, parent, outcome, updated) VALUES ('XYZ-2', 't', 'XYZ-1', 'XYZ-1', 6);
    INSERT INTO tickets (id, source, updated) VALUES ('ABC-1', 't', 7);`);
  const db = open(file);
  try {
    assert.deepEqual(db.outcomes().map(o => [o.id, o.order]), [['XYZ-1', 1], ['ABC-1', 2]]);
    assert.ok(!db.raw.prepare('PRAGMA table_info(outcomes)').all().some(c => c.name === 'wave'));
    db.upsertTicket({ id: 'ABC-9', source: 't' });
    assert.deepEqual(db.outcome('ABC-9'), { id: 'ABC-9', order: 3, created: db.outcome('ABC-9').created });
    assert.equal(db.ticket('ABC-1').team, null);
  } finally { db.close(); }
});

test('the account pool tables come from a migration, and the intake table has one accessor, db.kv', () => {
  const db = open(':memory:');
  const names = db.raw.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name);
  assert.ok(names.includes('account_usage') && names.includes('account_state'));
  assert.equal(db.kv('x:y'), null);
  db.kv('x:y', 5);
  assert.equal(db.kv('x:y'), '5');
  db.kv('x:y', 'z');
  assert.equal(db.kv('x:y'), 'z');
  db.close();
});

test('a read of the steps of one id by its name uses an index, not a scan of every done step', () => {
  const db = open(':memory:');
  const plan = db.raw.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM steps s WHERE s.id=? AND s.state='done' AND s.at>?`).all('build/merged', 0).map(r => r.detail).join('\n');
  assert.match(plan, /USING (COVERING )?INDEX steps_id/);
  db.close();
});

test('a step restart after a wait or a redo does not count as a crash cut-off', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'a', source: 'test', job: 'build', outcome: 'x' });
  db.startRun({ id: 'r', ticket: 'a', job: 'build', ttl: 100 });
  for (let i = 0; i < 3; i++) { db.setStep('r', 's', 'running'); db.setStep('r', 's', 'waiting', { wake: 'x', until: { kind: 'event', events: ['x'] } }); }
  db.setStep('r', 's', 'running');
  assert.equal(db.step('r', 's').attempts, 1, 'waits do not add up');
  db.setStep('r', 's', 'running'); // a restart from running: a crash
  assert.equal(db.step('r', 's').attempts, 2);
});

test('the count of crash cut-offs of a step stays across a wait or a planned stop, and a redo starts it again', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'a', source: 'test', job: 'build', outcome: 'x' });
  db.startRun({ id: 'r', ticket: 'a', job: 'build', ttl: 100 });
  db.setStep('r', 's', 'running'); db.setStep('r', 's', 'running'); db.setStep('r', 's', 'running'); // two crashes
  assert.equal(db.step('r', 's').attempts, 3);
  db.setStep('r', 's', 'waiting', { retryAt: 1, until: { kind: 'time', at: 1 } }); db.setStep('r', 's', 'running');
  assert.equal(db.step('r', 's').attempts, 3, 'a wait does not forget the crashes');
  db.interruptSteps('r'); db.setStep('r', 's', 'running');
  assert.equal(db.step('r', 's').attempts, 3, 'a planned stop neither adds nor forgets');
  db.setStep('r', 's', 'redo'); db.setStep('r', 's', 'running');
  assert.equal(db.step('r', 's').attempts, 1, 'a redo is a new round');
});

test('tx keeps the original error when SQLite already rolled the transaction back', () => {
  const db = open();
  const boom = new Error('disk full');
  assert.throws(() => db.tx(() => { db.raw.exec('ROLLBACK'); throw boom; }), e => e === boom);
  assert.equal(db.tx(() => 7), 7); // the connection stays usable and depth is reset
});

test('a snapshot is kept before a migration climb and the newest few are kept', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'old.db');
    v030(path, `INSERT INTO tickets (id,source,updated) VALUES ('kept','test',1)`);
    assert.equal(snapshots(path).length, 0);
    const db = open(path);
    const snaps = snapshots(path);
    assert.equal(snaps.length, 1);
    const copy = new DatabaseSync(snaps[0]);
    assert.equal(copy.prepare(`SELECT id FROM tickets`).get().id, 'kept');
    copy.close();
    for (let i = 0; i < 8; i++) { await db.snapshot(); }
    assert.equal(snapshots(path).length, 6, 'the newest 5 and the pre-migration copy');
    assert.ok(snapshots(path).includes(snaps[0]));
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pruning keeps the newest 5, the newest pre-migration copy and the newest copy of each of the last 7 days', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    const db = open(path);
    const folder = `${path}.snapshots`;
    mkdirSync(folder, { recursive: true });
    const day = 86_400_000, today = Math.floor(Date.now() / day);
    const at = (d, h) => (today - d) * day + h * 3_600_000; // d days ago, at hour h (UTC) of that day
    const put = (t, v) => writeFileSync(join(folder, `${String(t).padStart(15, '0')}-v${v}.db`), 'x');
    put(at(40, 12), 3); put(at(30, 12), 4); // the later of the two is the newest pre-migration copy
    for (let d = 1; d <= 9; d++) { put(at(d, 12), SCHEMA_VERSION); put(at(d, 13), SCHEMA_VERSION); } // two a day
    await db.snapshot();
    const kept = snapshots(path).map(f => f.slice(f.lastIndexOf('/') + 1).replace(/^0*(\d+)-v(\d+)\.db$/, '$1:$2'));
    const old = kept.filter(n => Number(n.split(':')[0]) < at(0, 0)); // the copy this call took is from today
    assert.equal(kept.length, old.length + 1);
    assert.deepEqual(old.sort(), [`${at(30, 12)}:4`, ...[[1, 12], [1, 13], [2, 12], [2, 13], [3, 13], [4, 13], [5, 13], [6, 13]].map(([d, h]) => `${at(d, h)}:${SCHEMA_VERSION}`)].sort());
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('with a copy folder set, a snapshot also lands there and the same prune rule applies; a failed second copy raises but leaves the copy beside the database', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), away = join(dir, 'away');
    const db = open(path, { copyTo: away });
    for (let i = 0; i < 8; i++) { await db.snapshot(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3); }
    const names = d => readdirSync(d).filter(f => f.endsWith('.db')).sort();
    assert.equal(names(away).length, 5);
    assert.deepEqual(names(away), names(`${path}.snapshots`));
    db.close();
    const file = join(dir, 'a-file');
    writeFileSync(file, 'x');
    const bad = open(path, { copyTo: join(file, 'under') }); // a folder cannot be made under a file
    const before = snapshots(path).length;
    await assert.rejects(bad.snapshot());
    assert.equal(snapshots(path).length, Math.min(before + 1, 5), 'the copy beside the database was still taken');
    bad.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a waiting run reads its ticket events through an index', () => {
  const db = open(':memory:');
  const plan = db.raw.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM events WHERE ticket=? AND at>=? AND type IN (SELECT value FROM json_each(?))`).all('T-a', 0, '[]').map(r => r.detail).join(' ');
  assert.match(plan, /events_ticket_at/);
});

test('a boot whose migration fails again and again leaves the good snapshots as they were', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'bad.db');
    const first = open(path);
    for (let i = 0; i < 3; i++) { await first.snapshot(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3); }
    first.raw.exec(`UPDATE meta SET value='6' WHERE key='version'`); // step 7 adds a column that is already there: it fails
    first.close();
    const before = snapshots(path);
    assert.equal(before.length, 3);
    for (let i = 0; i < 8; i++) assert.throws(() => open(path), /duplicate column/);
    assert.deepEqual(snapshots(path), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a corrupt work database refuses to start and names the newest snapshot', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    const db = open(path); await db.snapshot(); db.close();
    const snap = snapshots(path)[0];
    const buf = readFileSync(path); for (let i = 100; i < buf.length; i++) buf[i] = 0xAB;
    writeFileSync(path, buf); rmSync(`${path}-wal`, { force: true }); rmSync(`${path}-shm`, { force: true });
    assert.throws(() => open(path), e => e.message.includes(snap));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a deleted or empty work database is never replaced by a fresh one while snapshots exist', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    const db = open(path); await db.snapshot(); db.close();
    rmSync(path); rmSync(`${path}-wal`, { force: true }); rmSync(`${path}-shm`, { force: true });
    assert.throws(() => open(path), /snapshots of it exist/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a transaction inside a transaction is a savepoint: a caught inner error undoes the inner writes only', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'N-1', source: 'test', title: 'outer', job: 'build', intent: 'open' });
  db.tx(() => {
    db.addEntry({ ticket: 'N-1', kind: 'note', body: { text: 'outer' }, key: 'n:outer' });
    assert.throws(() => db.tx(() => {
      db.addEntry({ ticket: 'N-1', kind: 'note', body: { text: 'inner' }, key: 'n:inner' });
      throw new Error('inner failed');
    }), /inner failed/);
    db.addEntry({ ticket: 'N-1', kind: 'note', body: { text: 'after' }, key: 'n:after' });
  });
  assert.deepEqual(db.entries('N-1', 'note').map(e => e.key).sort(), ['n:after', 'n:outer']);
});

test('a run that has not ended keeps its pull request across the climb from v0.3.0, which recorded it only in a step output', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'old.db');
    v030(path, `INSERT INTO tickets (id,source,updated) VALUES ('T-live','test',1), ('T-over','test',1);
      INSERT INTO runs (id,ticket,job,state,started) VALUES ('live','T-live','build','running',1);
      INSERT INTO runs (id,ticket,job,state,started,ended) VALUES ('over','T-over','build','done',1,2);
      INSERT INTO steps (run,id,state,output,at) VALUES ('live','make','done','{"result":"see https://github.com/o/r/pull/3"}',1),
        ('live','open','done','"https://github.com/o/r/pull/7"',1), ('over','open','done','"https://github.com/o/r/pull/9"',1);`);
    const db = open(path);
    assert.equal(db.pr('live'), 7);
    assert.equal(db.pr('over'), null);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a snapshot that was cut off leaves no half-written copy or journal behind: the next snapshot sweeps them', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'w.db');
    const db = open(path);
    await db.snapshot();
    const folder = `${path}.snapshots`;
    writeFileSync(join(folder, '000000000000001-v1.db.part'), 'half');
    writeFileSync(join(folder, '000000000000001-v1.db.part-journal'), 'half');
    for (const f of ['.part', '.part-journal']) utimesSync(join(folder, `000000000000001-v1.db${f}`), 1, 1); // no copy writes them any more
    await db.snapshot();
    assert.deepEqual(readdirSync(folder).filter(f => f.includes('.part')), []);
    assert.ok(snapshots(path).length >= 1);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a v0.3.0 database climbs to the shape a new one has and keeps its rows, with the outcomes, intents and lines the release lacked', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'old.db');
    v030(path, `INSERT INTO tickets (id,source,stage,updated,body) VALUES ('A-1','test','done',1,'Done when
- the page loads
- the log is clean'), ('B-1','test','stopped',2,NULL), ('B-2','test','stopped',3,NULL), ('C-1','test','running',4,NULL);
      INSERT INTO runs (id,ticket,job,state,started,ended) VALUES ('B-2#1','B-2','build','failed',1,2), ('C-1#1','C-1','build','paused',1,NULL),
        ('C-1#2','C-1','build','running',2,NULL), ('C-1#3','C-1','build','waiting',3,NULL);
      INSERT INTO steps (run,id,state,output,at) VALUES ('C-1#1','review','done','{"keepOpen":true}',1);
      INSERT INTO entries (key,ticket,kind,body,at) VALUES ('withdrawn:C-1#2','C-1','withdrawn','{}',1);`);
    const db = open(path), fresh = open();
    const shape = d => d.raw.prepare(`SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name`).all().map(r => ({ ...r }));
    const columns = d => d.raw.prepare(`SELECT m.name t, c.name, c.type, c."notnull", c.dflt_value FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type='table' ORDER BY 1, c.cid`).all().map(r => ({ ...r }));
    assert.deepEqual(shape(db), shape(fresh));
    assert.deepEqual(columns(db), columns(fresh));
    assert.equal(version(db), SCHEMA_VERSION);
    assert.deepEqual(db.outcomes().map(o => o.id), ['A-1', 'B-1', 'B-2', 'C-1']);
    assert.deepEqual(['A-1', 'B-1', 'B-2'].map(id => db.ticket(id).intent), ['closed', 'cancelled', 'open']);
    assert.deepEqual(db.lines('A-1').map(l => l.text), ['the page loads', 'the log is clean']);
    assert.deepEqual(['C-1#1', 'C-1#2', 'C-1#3'].map(id => db.run(id).state), ['superseded', 'cancelled', 'waiting'], 'one open run per ticket: the newest');
    assert.equal(db.run('C-1#1').end_reason, 'keep_open');
    assert.equal(db.run('C-1#2').end_reason, 'withdrawn');
    assert.throws(() => db.raw.exec(`UPDATE runs SET state='nowhere' WHERE id='C-1#3'`), /not known/);
    db.close(); fresh.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a v0.3.5 database (schema 33) climbs to the shape a new one has and keeps its rows', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'board.db'), fresh = join(dir, 'fresh.db');
    v035(path, `INSERT INTO tickets (id,source,updated,intent) VALUES ('kept','test',1,'open');
      INSERT INTO runs (id,ticket,job,state,started) VALUES ('kept#1','kept','build','running',1);
      INSERT INTO steps (run,id,state,output,at) VALUES ('kept#1','pr','done','"https://example.invalid/o/r/pull/12"',1)`);
    open(fresh).close();
    const db = open(path);
    assert.equal(db.ticket('kept').id, 'kept');
    db.upsertTicket({ id: 'new', source: 'test', labels: ['x'] });
    db.close();
    const shape = f => { const d = new DatabaseSync(f, { readOnly: true }); const o = d.prepare(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name`).all()
      .map(r => r.type === 'table' ? [r.name, d.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${r.name}') ORDER BY name`).all()] : [r.name, r.sql.replace(/\s+/g, ' ')]);
      const meta = k => d.prepare('SELECT value FROM meta WHERE key=?').get(k)?.value; const out = [o, meta('version'), meta('pr:kept#1')]; d.close(); return out; };
    const [was, version, pr] = shape(path), [want] = shape(fresh);
    assert.deepEqual(was, want);
    assert.deepEqual([version, pr], [String(SCHEMA_VERSION), '12']);
    assert.equal(readdirSync(`${path}.snapshots`).length, 1, 'a copy was taken before the climb');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('opening a database again reads no ticket text and writes nothing, even for a ticket whose text names Done when without a list', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'w.db');
    const first = open(path);
    first.upsertTicket({ id: 'N-1', source: 'test', body: 'This is done when the owner is happy.' });
    first.close();
    rmSync(`${path}.wake`, { force: true });
    open(path).close();
    assert.equal(existsSync(`${path}.wake`), false, 'the second open made a write');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an alarm row with no text is a failure counter: it counts, holds a deadline, is never listed, and clears away', () => {
  const db = open(':memory:');
  assert.equal(db.alarm({ key: 'k', until: 50 }), 1);
  assert.equal(db.alarm({ key: 'k', until: 90 }), 2);
  assert.deepEqual(db.alarmed('k'), { count: 2, until: 90 });
  assert.deepEqual(db.alarms(), []);
  assert.equal(db.alarm({ key: 'k', text: 'gave up' }), 3);
  assert.equal(db.alarms()[0].text, 'gave up');
  db.clearAlarm('k');
  assert.deepEqual(db.alarmed('k'), { count: 0, until: null });
  db.alarm({ key: 'q' }); db.clearAlarm('q');
  assert.equal(db.raw.prepare(`SELECT count(*) n FROM alarms WHERE key='q'`).get().n, 0);
  db.close();
});

test('a new text blob is stored compressed and reads back whole; an old uncompressed text blob still reads', () => {
  const db = open();
  const text = 'You build the ticket. '.repeat(400);
  const hash = db.putBlob(text, 'text/plain');
  const stored = db.raw.prepare('SELECT data FROM blobs WHERE hash=?').get(hash).data;
  assert.ok(stored.length < text.length / 4, `stored ${stored.length} bytes of ${text.length}`);
  assert.equal(Buffer.from(db.blob(hash).data).toString('utf8'), text);
  db.raw.prepare('INSERT INTO blobs (hash,type,data,at) VALUES (?,?,?,?)').run('old', 'text/plain', 'an old prompt', 1); // as main stored a prompt
  assert.equal(String(db.blob('old').data), 'an old prompt');
  db.raw.prepare('INSERT INTO blobs (hash,type,data,at) VALUES (?,?,?,?)').run('doc', 'text/markdown', Buffer.from('# An old document'), 1); // as main stored a file
  assert.equal(Buffer.from(db.blob('doc').data).toString('utf8'), '# An old document');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, ...Buffer.alloc(500)]);
  assert.deepEqual(Buffer.from(db.raw.prepare('SELECT data FROM blobs WHERE hash=?').get(db.putBlob(png, 'image/png')).data), png, 'a picture is stored as it is');
});

test('the prompts of a run that ended more than 14 days ago are pruned; a live run\'s prompt and a later run\'s pictures stay', async () => {
  let t = 0;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  db.upsertTicket({ id: 'T-2', source: 't', job: 'build' });
  db.startRun({ id: 'old', ticket: 'T-1', job: 'build' });
  db.recordInputs('old', 'a', { command: 'the old prompt', pictures: '[]' });
  db.startRun({ id: 'live', ticket: 'T-2', job: 'build' });
  db.recordInputs('live', 'a', { command: 'the live prompt' });
  assert.ok(db.moveRun('old', ['running'], 'done'));
  const [oldPrompt] = db.runInputs('old').filter(i => i.role === 'command').map(i => i.hash);
  t = 13 * DAY;
  assert.equal(await db.pruneRunInputs(), 0, 'not yet 14 days');
  t = 15 * DAY;
  assert.equal(await db.pruneRunInputs(), 1);
  assert.equal(db.blob(oldPrompt), undefined, 'the old prompt is gone');
  assert.deepEqual(db.runInputs('old').map(i => i.role), ['pictures'], 'pictures a later run reads stay');
  assert.equal(String(db.blob(db.runInputs('live')[0].hash).data), 'the live prompt');
});

test('the prune of old prompts lets other work run between its reads, and keeps a prompt an entry names, one written meanwhile too', async () => {
  let t = 0;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  db.startRun({ id: 'old', ticket: 'T-1', job: 'build' });
  db.recordInputs('old', 'a', { command: 'gone', first: 'named before', second: 'named meanwhile' });
  assert.ok(db.moveRun('old', ['running'], 'done'));
  const hash = Object.fromEntries(db.runInputs('old').map(i => [i.role, i.hash]));
  const entry = db.raw.prepare(`INSERT INTO entries (key, ticket, kind, body, at) VALUES (?, 'T-1', 'test', ?, 0)`);
  for (let i = 0; i < 20; i++) entry.run(`e${i}`, JSON.stringify({ text: i === 7 ? `see ${hash.first}` : 'x' }));
  t = 15 * DAY;
  let turns = 0, open_ = true;
  const other = () => { if (!open_) return; if (++turns === 3) db.raw.prepare(`UPDATE entries SET body=? WHERE key='e0'`).run(JSON.stringify({ text: hash.second })); setImmediate(other); };
  setImmediate(other);
  assert.equal(await db.pruneRunInputs(14, { slice: 2 }), 1);
  open_ = false;
  assert.ok(turns >= 5, `other work ran ${turns} times during the prune`);
  assert.equal(db.blob(hash.command), undefined);
  assert.equal(String(db.blob(hash.first).data), 'named before');
  assert.equal(String(db.blob(hash.second).data), 'named meanwhile');
});

test('the cached ticket list drops a ticket renumbered onto a stored number, with no count of the table', () => {
  const db = open();
  db.upsertTicket({ id: 'R-1', source: 't' });
  db.upsertTicket({ id: 'R-2', source: 't' });
  assert.deepEqual(db.tickets().map(t => t.id).sort(), ['R-1', 'R-2']);
  assert.equal(db.renumber('R-1', 'R-2'), true);
  assert.deepEqual(db.tickets().map(t => t.id), ['R-2']);
});

test('keyed parses the bodies of a stored list once, and a write to that list parses it again', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'K', source: 's', job: 'build', intent: 'open', title: 'K' });
  for (let i = 0; i < 5; i++) db.addEntry({ ticket: 'K', kind: 'note', key: `kp:${i}`, body: { text: 't', read: { n: i } } });
  const real = JSON.parse; let parses = 0;
  JSON.parse = (...a) => { parses++; return real(...a); };
  try {
    for (let i = 0; i < 4; i++) assert.deepEqual(db.keyed('kp:').map(e => e.body.read.n), [0, 1, 2, 3, 4]);
    assert.equal(parses, 5, 'five bodies parsed for four reads');
    const a = db.keyed('kp:'); a.pop(); a[0].key = 'changed';
    assert.equal(db.keyed('kp:').length, 5, 'a caller that edits its list leaves the next read alone');
    assert.equal(db.keyed('kp:')[0].key, 'kp:0');
    db.addEntry({ ticket: 'K', kind: 'note', key: 'kp:5', body: { text: 't', read: { n: 5 } } });
    assert.deepEqual(db.keyed('kp:').map(e => e.body.read.n), [0, 1, 2, 3, 4, 5]);
  } finally { JSON.parse = real; }
});

test('a run that waits keeps no end time, so a 15 day old waiting run keeps its inputs, and the database refuses an open run with an end time', async () => {
  let t = 0;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  db.startRun({ id: 'wait', ticket: 'T-1', job: 'build' });
  db.recordInputs('wait', 'a', { command: 'the waiting prompt' });
  assert.ok(db.moveRun('wait', ['running'], 'waiting'));
  const row = db.raw.prepare(`SELECT ended, left_slot FROM runs WHERE id='wait'`).get();
  assert.equal(row.ended, null, 'a wait ends nothing');
  assert.equal(row.left_slot, 0, 'it records when the run left its slot');
  t = 15 * DAY;
  assert.equal(await db.pruneRunInputs(), 0);
  assert.equal(db.runInputs('wait').length, 1, 'the inputs of a waiting run stay');
  assert.throws(() => db.raw.prepare(`UPDATE runs SET ended=5 WHERE id='wait'`).run(), /a run that is open has no end time/);
  assert.throws(() => db.raw.prepare(`INSERT INTO runs (id, ticket, job, state, started, ended) VALUES ('x','T-1','build','running',1,2)`).run(), /a run that is open has no end time/);
});
