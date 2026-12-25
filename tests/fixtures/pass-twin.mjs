// The twin harness: two boards built the same, a controller on each, the same random changes applied to both and a tick of each after
// every change. All that the engine stored and asked of its adapters must then be equal. A change to how the pass reads the board is
// proven by putting today's code on one side and the new code on the other (tests/pass-twin.test.mjs).
//
// twin({ seed, changes, left, right }) -> { diff, logs, counts }. A side is { wrap(db), cfg }: wrap gives the database handle its
// controller gets (over() below changes some of its functions), cfg is laid over the controller's settings. diff is null, or
// { seed, change, name, what, left, right } for the first difference.
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../../src/db.mjs';
import { createController } from '../../src/controller.mjs';
import { tellStuckProofs, askCheck } from '../../src/proof-schedule.mjs';
import { tellHomeless } from '../../src/intake.mjs';
import { ask, answer } from '../../src/questions.mjs';
import { time } from '../../src/until.mjs';
import { PROOF_JOB } from '../../src/proof-read.mjs';
import { REPORT_JOB } from '../../src/report.mjs';
import { burstOf, CELL } from '../../src/burst.mjs';
import { remoteOf, PLACE } from '../../adapters/agent/remote.mjs';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, T0 = Date.UTC(2026, 0, 5, 12), TTL = 10 * MIN, JOB = 'outside-job';
const HEAT_BASE = Date.UTC(2100, 0, 1); // a heat verdict's write time lies far ahead of the machine's clock, so it never reads as stale
const REPOS = ['web', 'api', 'ops'];

function mulberry32(a) {
  return () => { a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
// A number from words alone: what a job does depends on its run and the change, never on the order the two sides ran in.
const hash = (...words) => { let h = 2166136261; for (const c of words.join('|')) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };

// A database handle with some functions replaced, the one a job writes through (forRun) included.
// The pass reads through db.shared, which would go round the replaced functions, so the handle has none and the pass reads copies.
export function over(db, make) {
  const put = h => Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(h), ...Object.getOwnPropertyDescriptors(make(h)), shared: { value: undefined } });
  const out = put(db), forRun = db.forRun;
  out.forRun = (...a) => put(forRun(...a));
  return out;
}

const LANES = [{ id: 'web', key: 'repo', values: ['web'], slots: 2 }, { id: 'api', key: 'repo', values: ['api'], slots: 1 }, { id: 'ops', key: 'repo', values: ['ops'], slots: 1 }];
const runbook = (id, steps) => ({ id, steps });
const RUNBOOKS = {
  build: runbook('build', [{ id: 'work', kind: 'code', run: 'work' }, { id: 'gate', kind: 'wait', until: 'gate' }, { id: 'merge', kind: 'wait', until: 'merge' }]),
  review: runbook('review', [{ id: 'work', kind: 'code', run: 'work' }]),
  [PROOF_JOB]: runbook(PROOF_JOB, [{ id: 'read', kind: 'code', run: 'read' }]),
  [REPORT_JOB]: runbook(REPORT_JOB, [{ id: 'read', kind: 'code', run: 'read' }]),
};

// The jobs. They run in this process. Some leave their run to a job outside the engine, which holds its slot until a change ends it.
function jobs(world) {
  // A job answers only when its pass has ended, so a gap in the pass (src/controller.mjs `gap`) never changes which job ends first.
  const work = async ({ db, run, ticket }) => {
    await world.hold;
    const n = hash(world.seed, run, world.n) % 20;
    if (n < 9) { db.moveRun(run, ['running', 'interrupted'], 'running', { owner: JOB, claimUntil: db.now() + TTL }); return {}; } // taken over: its next write is refused
    if (n === 9) throw Object.assign(new Error('fetch failed: connection reset'), { kind: 'transient', retryAt: db.now() + 2 * MIN });
    if (n === 10) throw new Error(`the build of ${ticket.id} broke`);
    return { ok: true };
  };
  const gate = async ({ run }) => { await world.hold; return hash(world.seed, 'gate', run, world.n) % 2 === 0; };
  gate.wake = 'check.finished';
  const merge = async ctx => {
    await world.hold;
    const pr = 1 + hash(ctx.run) % 40;
    if (hash(world.seed, 'merge', ctx.run, world.n) % 2 === 0) return true;
    ctx.db.setPr(ctx.run, pr);
    ctx.said = { pr, on: 'checks' };
    return false;
  };
  merge.wake = 'pr.merged';
  return { code: { work, read: async () => { await world.hold; return { read: true }; } }, waits: { gate, merge } };
}

// Stub adapters that record each call, in order.
function stubs(world, calls) {
  const note = (who, name, args) => calls.push(`${who}.${name} ${JSON.stringify(args, (k, v) => (k === 'db' || v?.upsertTicket ? undefined : v))}`);
  const rec = (who, fns) => Object.fromEntries(Object.entries(fns).map(([name, f]) => [name, (...a) => { note(who, name, a); return f(...a); }]));
  let made = 0;
  const tracker = { name: 'fake', parentJob: 'review', ...rec('tracker', { comment: async () => {}, create: async () => ({ id: `NEW-${++made}` }), block: async () => {}, unblock: async () => {}, updateBody: async () => {}, setTitle: async () => {} }) };
  const github = { slug: 'o/web', ...rec('github', { prStates: async () => [...world.prs].map(([number, signature]) => ({ number, signature })), disarmMerge: async () => {},
    pr: async () => ({ checks: { pending: [], failing: [] } }), checks: async () => ({}), rerunFailed: async () => {} }) };
  const remoteSlots = remoteOf({ cmd: ['of-twin-no-such-command'], slots: 2, repos: ['web', 'api'] });
  const agent = { remoteSlots, burst: burstOf({ endsAt: '2027-01-01T00:00:00Z', maxCells: 2, cells: 2 }, T0),
    limitMs: () => MIN, branchPrefix: 'of/', cells: rec('cells', { tick: async (_db, burst) => burst }),
    ...rec('agent', { save: async () => null, finish: async () => null, handOff: async () => {}, handBack: async () => {}, repoList: async () => ['web', 'api'], interpret: async n => ({ kind: 'answer', text: n.text }), reply: async () => 'noted' }) };
  return { tracker, github, agent };
}

// The board: 40 outcomes, 400 tickets, 12 proof lines, 10 waiting runs and 3 running ones.
function build(db) {
  const TRIGGERS = [{ type: 'clock', every: 1, unit: 'hours' }, { type: 'clock', every: 1, unit: 'days' }, { type: 'event', event: 'pr-merged' }, { type: 'event', event: 'ci-finished' }];
  db.tx(() => {
    for (let g = 0; g < 40; g++) {
      const repo = REPOS[g % 3], proof = g < 12;
      db.upsertTicket({ id: `G-${g}`, source: 'test', job: 'review', intent: 'open', title: `outcome ${g}`, repo, blockers: g % 7 === 6 ? [`G-${g - 1}`] : [],
        ...(proof && { body: `Goal\n\n## Done when\n- Line 1 holds [line-1]` }) });
      if (proof) db.setTypedProof(`G-${g}`, 1, { target: 'yes', window: null, trigger: TRIGGERS[g % 4], source: { type: 'judged-text', text: 'the build log', question: 'Did the build run?' }, readOn: 'anywhere' });
      for (let k = 0; k < 9; k++) db.upsertTicket({ id: `K-${g}-${k}`, source: 'test', job: 'build', title: `ticket ${g}.${k}`, parent: `G-${g}`, outcome: `G-${g}`, repo, rank: (g * 10 + k) % 97,
        priority: (g + k) % 11 === 0 ? 1 : 0, blockers: k === 8 ? [`K-${g}-0`] : [], ...(proof && k < 2 && { line: 1 }), intent: proof && k < 2 && g % 2 === 0 ? 'closed' : 'open' });
    }
    for (let i = 0; i < 13; i++) {
      const ticket = `K-${13 + i}-2`, id = `${ticket}#seed`, lane = LANES[(13 + i) % 3].id;
      db.startRun({ id, ticket, job: 'build', lane, ttl: TTL, owner: JOB, runbook: RUNBOOKS.build });
      if (i >= 10) continue;
      db.setStep(id, 'build/work', 'done', {});
      db.setStep(id, 'build/gate', 'waiting', { until: time(T0 + (i + 1) * 5 * MIN) });
      db.moveRun(id, ['running'], 'waiting');
    }
  });
}

// One change: its name, and what it does to a side. Every random value is drawn here, once, from the left board, so both sides get the same.
function change(rand, world, L) {
  const pick = list => (list.length ? list[Math.floor(rand() * list.length)] : null);
  const col = (sql, ...a) => L.db.raw.prepare(sql).all(...a).map(r => Object.values(r)[0]);
  const ticket = () => pick(col('SELECT id FROM tickets ORDER BY id'));
  const child = () => pick(col('SELECT id FROM tickets WHERE parent IS NOT NULL ORDER BY id'));
  const outcome = () => pick(col(`SELECT id FROM tickets WHERE job='review' AND parent IS NULL ORDER BY id`));
  const run = (...states) => pick(col(`SELECT id FROM runs WHERE state IN (${states.map(() => '?').join(',')}) ORDER BY id`, ...states));
  const uid = `${world.n}`, far = rand() < 0.5; // half of the writes come through a second connection, as a job's do
  const write = (name, fn) => [name, S => fn(far ? S.job : S.db, S)];
  const set = (name, id, fields) => write(name, db => db.upsertTicket({ id, source: db.ticket(id).source, ...fields }));
  const event = (name, ev) => write(name, db => db.addEvent({ key: `twin:${uid}`, source: 'test', ...ev }));
  const outside = (name, fn) => { fn(); return [name, () => {}]; }; // a change to the world around both boards
  const conf = (name, next) => [name, S => S.ctl.configure(next)];

  const kinds = [
    [6, () => { const g = outcome(), r = pick(REPOS), p = rand() < 0.2 ? 1 : 0; return write('add', db => db.upsertTicket({ id: `N-${uid}`, source: 'test', job: 'build', parent: g, outcome: g, repo: r, title: `new ${uid}`, priority: p })); }],
    [4, () => set('close', child(), { intent: 'closed' })],
    [1, () => set('close-outcome', outcome(), { intent: 'closed' })],
    [2, () => set('cancel', child(), { intent: 'cancelled' })],
    [2, () => set('park', ticket(), { intent: 'held' })],
    [4, () => { const id = pick(col(`SELECT id FROM tickets WHERE intent<>'open' ORDER BY id`)); return id ? set('reopen', id, { intent: 'open' }) : null; }],
    [2, () => { const id = ticket(); return event('tracker-upsert', { type: 'ticket.upsert', ticket: id, payload: { id, intent: pick(['open', 'held', 'closed']) } }); }],
    [2, () => set('sign', ticket(), { signed: rand() < 0.4 })],
    [4, () => set('priority', ticket(), { priority: pick([0, 1, 2, 3]) })],
    [4, () => set('rank', ticket(), { rank: Math.floor(rand() * 100) })],
    [3, () => { const id = child(), on = child(); return id && on < id ? set('blockers', id, { blockers: rand() < 0.3 ? [] : [on] }) : null; }],
    [2, () => { const g = outcome(); return set('move', child(), { parent: g, outcome: g }); }],
    [1, () => set('labels', ticket(), { labels: pick([[], ['bug'], ['stream:web'], ['stream:api']]) })],
    [1, () => { const id = pick(col('SELECT id FROM tickets WHERE parent IS NOT NULL AND id NOT IN (SELECT ticket FROM runs) ORDER BY id')); return write('delete', db => db.raw.prepare('DELETE FROM tickets WHERE id=?').run(id)); }],
    [4, () => { const id = child(), lane = pick(LANES).id; return write('outside-start', db => db.startRun({ id: `${id}#twin-${uid}`, ticket: id, job: 'build', lane, ttl: TTL, owner: JOB, runbook: RUNBOOKS.build })); }],
    [8, () => { const id = run('running'), to = pick(['done', 'done', 'failed', 'interrupted']); return id ? write(`run-${to}`, db => db.moveRun(id, ['running'], to)) : null; }],
    [3, () => { const id = run('running'), ms = Math.floor(rand() * 5 * MIN); return id ? write('retry-wait', db => { db.setStep(id, 'build/work', 'waiting', { retryAt: db.now() + ms, kind: 'transient', tries: 1, faults: 1, error: 'fetch failed', until: time(db.now() + ms) }); db.moveRun(id, ['running'], 'waiting'); }) : null; }],
    [3, () => { const id = run('running'); return id ? write('lapse', db => db.moveRun(id, ['running'], 'running', { claimUntil: 1 })) : null; }],
    [12, () => { const id = ticket(); return write('ask', db => ask(db, id, { text: `Which way for ${id}?`, choices: [{ label: 'left', description: 'Go left.' }, { label: 'right', description: 'Go right.' }], suggestion: 'left', evidence: `asked at change ${uid}`, quoted: true, need: { kind: 'ticket' } })); }],
    [10, () => { const id = pick(col(`SELECT q.ticket FROM entries q WHERE q.kind='question' AND NOT EXISTS (SELECT 1 FROM entries a WHERE a.ticket=q.ticket AND a.round=q.round AND a.kind='answer') ORDER BY q.ticket`)), choice = pick(['left', 'right', 'Try again', 'Drop it']);
      return id ? write('answer', db => { const q = db.openQuestion(id); if (q) answer(db, id, { round: q.round, choice }); }) : null; }],
    [2, () => event('note', { type: 'note', ticket: ticket(), source: 'ui', payload: { text: `note ${uid}` } })],
    [4, () => event('merged', { type: 'pr.merged', ticket: child(), source: 'github' })],
    [4, () => { const repo = `o/${pick(REPOS)}`; return event('check-finished', { type: 'check.finished', ticket: ticket(), source: 'github', payload: { repo, prs: [1] } }); }],
    [1, () => event('release', { type: 'release.published', source: 'github', payload: {} })],
    [3, () => { const pr = 1 + Math.floor(rand() * 40); return outside('pr-changed', () => world.prs.set(pr, `sig-${uid}`)); }],
    [2, () => { const g = `G-${Math.floor(rand() * 12)}`, result = pick(['met', 'not met']); return write('check-in', db => db.addCheckIns(g, 1, [{ at: db.now(), value: null, result, evidence: `check ${uid}`, source: 'test' }])); }],
    [1, () => { const g = `G-${Math.floor(rand() * 12)}`; return set('line-edit', g, { body: `Goal\n\n## Done when\n- Line 1 holds, as of change ${uid} [line-1]` }); }],
    [2, () => { const g = `G-${Math.floor(rand() * 12)}`; return write('ask-check', db => askCheck(db, g, 1)); }],
    [4, () => outside('heat', () => { world.hot = !world.hot; })],
    [4, () => { const n = pick([1, 2]), up = rand() < 0.7; return write(up ? 'cell-up' : 'cell-down', db => {
      const id = `cell-${n}`, was = JSON.parse(db.kv(`${CELL}${id}`) ?? 'null');
      db.kv(`${CELL}${id}`, JSON.stringify(up ? { run: null, ...was, id, state: 'up', url: `${id}.example.invalid`, startedAt: db.now(), upAt: db.now(), idleSince: db.now() } : { ...was, id, state: 'dead' }));
    }); }],
    [2, () => { const lane = pick(LANES).id; return conf('pause-lane', { lanes: LANES.map(l => (l.id === lane ? { ...l, slots: 0 } : l)) }); }],
    [2, () => conf('lanes-back', { lanes: LANES })],
    [1, () => conf('pause', { paused: true })],
    [3, () => conf('unpause', { paused: false })],
    [2, () => conf('slots', { slots: pick([3, 4, 5]) })],
    [1, () => conf('runbooks', { runbooks: { ...RUNBOOKS, build: runbook('build', [{ ...RUNBOOKS.build.steps[0], with: { at: uid } }, ...RUNBOOKS.build.steps.slice(1)]) } })],
    [1, () => outside('next-day', () => { world.t += 25 * HOUR; world.mono += 25 * HOUR; })],
    [1, () => outside('sleep', () => { world.t += 25 * HOUR; })], // the wall clock moves and the steady one does not
    [2, () => { const id = child(); return write('rolled-back', db => { try { db.tx(() => { db.upsertTicket({ id, source: db.ticket(id).source, priority: 1, rank: 999 }); throw new Error('rolled back'); }); } catch {} }); }],
    [2, () => { const id = run('running', 'waiting') ?? 'none'; return write('kv-mark', db => db.kv(`${PLACE}${id}`, 'remote')); }],
    [3, () => ['none', () => {}]],
    // Waits pile up on a board no person looks after, and each one costs a plan in every tick: past the first ten, some are ended.
    [30, () => { const ids = col(`SELECT id FROM runs WHERE state='waiting' ORDER BY id`); if (ids.length <= 10) return null; const id = pick(ids), to = pick(['cancelled', 'failed', 'done']); return write(`wait-${to}`, db => db.moveRun(id, ['waiting'], to)); }],
  ];
  const total = kinds.reduce((n, [w]) => n + w, 0);
  for (;;) {
    let at = rand() * total;
    const made = kinds.find(([w]) => (at -= w) < 0)[1]();
    if (made) return made;
  }
}

// Everything a side stored: every table but the write counts (stamps), and the tick's own time mark.
function tables(side) {
  const raw = side.db.raw;
  side.names ??= raw.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'stamps' ORDER BY name`).all().map(r => r.name);
  return side.names.toSorted((x, y) => (y === 'runs') - (x === 'runs')).map(name => {
    const sql = name === 'runs' ? 'SELECT * FROM runs ORDER BY started, rowid' : name === 'blobs' ? 'SELECT hash, type, at FROM blobs ORDER BY hash'
      : name === 'meta' ? `SELECT * FROM meta WHERE key<>'tick' ORDER BY key` : `SELECT * FROM ${name} ORDER BY rowid`;
    const rows = (side.sql[name] ??= raw.prepare(sql)).all().map(r => JSON.stringify(r, (k, v) => (k === 'change' ? undefined : v)));
    // A run's place (kv) is read with the run it belongs to.
    if (name !== 'runs') return [name, rows];
    return [name, rows.map(r => `${r} place:${side.db.kv(`${PLACE}${JSON.parse(r).id}`)}`)];
  });
}

function first(what, a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) return { what: `${what}, row ${i}`, left: a[i] ?? null, right: b[i] ?? null };
  return null;
}

const BAD = /read only|not extensible|Cannot assign|Cannot add property/;

export async function twin({ seed = 1, changes = 300, left = {}, right = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-twin-'));
  const world = { seed, n: 0, t: T0, mono: 0, hot: false, prs: new Map() };
  const heatFile = join(dir, 'verdict'), rand = mulberry32(seed), logs = [], counts = { starts: 0, questions: 0, resumes: 0, changes: {} };
  const sides = [left, right].map((opt, i) => {
    const path = join(dir, `${i}.db`), now = () => world.t, log = m => logs.push(`${i ? 'right' : 'left'} change ${world.n}: ${m}`);
    const db = open(path, { now, log });
    const calls = [], adapters = stubs(world, calls), job = open(path, { now, log });
    for (const x of [db, job]) x.raw.exec('PRAGMA synchronous=OFF'); // nothing here outlives the test
    build(db);
    const handle = opt.wrap ? opt.wrap(db) : db;
    const ctl = createController(handle, { lanes: LANES, slots: 4, ttl: TTL, owner: 'twin', version: 'twin', runbooks: RUNBOOKS, ...jobs(world), adapters, log,
      policy: {}, rules: {}, disk: () => 1e12, mono: () => world.mono, heatFile, heatRiseMs: 20_000, heatStopMs: 45_000, repoMap: {},
      remoteMeter: async () => ({ asOf: world.t, everySec: 15, thermal: { state: world.hot ? 'hot' : 'cool' } }), ...opt.cfg });
    return { db, job, handle, ctl, calls, sql: {} };
  });
  const [L, R] = sides;
  let diff = null;
  // The tick as the engine runs it (src/intake.mjs tickOnce), then what the loop reads to set its timer.
  const tick = async side => {
    try {
      world.hold = new Promise(ok => { world.release = ok; });
      const started = await side.ctl.tick();
      world.release();
      tellStuckProofs(side.handle, world.t);
      tellHomeless(side.handle, LANES);
      await side.ctl.settle();
      return `started ${started}, next ${side.ctl.nextDue()}`;
    } catch (e) { world.release?.(); return `the tick threw: ${e.stack}`; }
  };
  try {
    for (let n = 0; n <= changes && !diff; n++) {
      world.n = n;
      let name = 'first tick';
      if (n) {
        const ms = Math.floor(rand() * 90_000);
        world.t += ms; world.mono += ms;
        const [kind, apply] = change(rand, world, L);
        name = kind;
        counts.changes[name] = (counts.changes[name] ?? 0) + 1;
        const said = sides.map(side => { try { apply(side); return 'applied'; } catch (e) { return `refused: ${e.message}`; } });
        if (said[0] !== said[1]) diff = { what: 'the change itself', left: said[0], right: said[1] };
      }
      // A hot machine writes its verdict again and again, so heat that lasts stops work.
      writeFileSync(heatFile, world.hot ? 'hot' : 'cool');
      const stamp = new Date(HEAT_BASE + world.t - T0);
      utimesSync(heatFile, stamp, stamp);
      const a = await tick(L), b = await tick(R);
      // The runs come first: a changed start shows there. Then the other tables, the calls, and what the tick gave.
      if (!diff) { const x = tables(L), y = tables(R).map(t => t[1]); for (const [i, [table, rows]] of x.entries()) diff ??= first(table, rows, y[i]); }
      diff ??= first('adapter calls', L.calls, R.calls) ?? (a === b ? null : { what: 'the tick', left: a, right: b });
      const bad = logs.find(m => BAD.test(m));
      if (!diff && bad) diff = { what: 'a log line says a shared row was written', left: bad, right: null };
      if (diff) diff = { seed, change: n, name, ...diff };
      L.calls.length = R.calls.length = 0;
    }
    const one = sql => L.db.raw.prepare(sql).get().n;
    counts.starts = one(`SELECT count(*) n FROM runs WHERE owner<>'${JOB}' OR id NOT LIKE '%#seed' AND id NOT LIKE '%#twin-%'`);
    counts.questions = one(`SELECT count(*) n FROM entries WHERE kind='question'`);
    counts.resumes = one('SELECT count(*) n FROM runs WHERE epoch>0');
    return { diff, logs, counts };
  } finally {
    for (const s of sides) { await s.ctl.shutdown({ grace: 10 }); s.job.close(); s.db.close(); }
    rmSync(dir, { recursive: true, force: true });
  }
}
