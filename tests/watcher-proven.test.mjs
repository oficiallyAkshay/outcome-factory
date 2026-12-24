// The watcher proven end to end: one test watcher runs on the engine (the controller, the review runbook, the CLI agent and the
// outbound screen), on a clock the test moves and on a database file it closes and opens again (an engine restart). The watcher
// looks at a value the test changes, and reads one named test item through the vault reader: a fake reader here, on the same code
// path as the 1Password reader (src/secrets.mjs). All values are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { holdReason } from '../src/router.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { forget, MASK } from '../src/secrets.mjs';
import { DatabaseSync } from 'node:sqlite';
import { answer } from '../src/questions.mjs';
import { FIX_IT, SKIP, REVERT, WATCH_MORE, WATCH_STOP } from '../src/watch.mjs';
import { filed } from './fixtures/filed.mjs';

const VALUE = 'made-up-test-item-value-7f3c', ITEM = { env: 'TEST_ITEM', vault: 'Test', item: 'Test watcher item', field: 'read key' };
const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md', retries: 1, secrets: [ITEM] },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const BUILD = { id: 'build', steps: [
  { id: 'make', kind: 'agent', index: '/build.md' },
  { id: 'push', kind: 'code', run: 'github.push' },
  { id: 'pr', kind: 'code', run: 'github.pr.open' }] };
const LANES = [{ id: 'l', catchAll: true, slots: 4 }];
const MIN = 60_000, DAY = 86_400_000, T0 = Date.UTC(2026, 11, 12, 12), LOOK = 240; // a look every 4 hours
const BODY = line => `Goal\n\n## Done when\n- ${line}`;
const out = r => `RESULT: ${JSON.stringify(r)}\n`;

// The value the watcher looks at, which the test changes: crashes by fingerprint, the version they are seen on, and whether that
// version holds the fix. `down`: the watcher's source fails.
// The clock the test moves; the watcher's retry time is on it, not on the real clock.
const clock = { now: T0 };
const world = { crashes: { 'crash-a': 3, 'crash-b': 2 }, version: '1.4.0', holdsFix: false, down: false };

// The test watcher, run as the agent's command: it reads the test item from its environment, looks at the world, and answers.
// It also prints the item's value in its answer, so the test shows that the value is masked wherever it would leave.
const saw = [];
async function watcher(cmd, args, opts) {
  const id = /Work on ticket ([\w-]+):/.exec(opts.input)?.[1];
  if (id !== 'W') return out({ status: 'done', result: `fixed, with key ${VALUE}`, leftOut: [], prKind: 'feature', title: 'Stop the crash', note: `The board now stops the crash that key ${VALUE} showed.`, picture: '.github/notes/crash.svg', steps: [{ target: '.oc-card', text: 'The card shows the fix.' }] });
  saw.push(opts.env[ITEM.env]);
  if (opts.env[ITEM.env] !== VALUE) return out({ status: 'failed', result: 'the test item was not read' });
  if (world.down) throw Object.assign(new Error(`the analytics source is down (key ${VALUE})`), { retryAt: clock.now });
  const total = Object.values(world.crashes).reduce((a, b) => a + b, 0);
  return out({ status: 'done', result: `watching with ${VALUE}`, verdict: 'wait', fixOutcome: 'F',
    lines: [{ line: 1, result: 'wait', next: LOOK, value: `${total} crashes a day`, method: 'crash events per day, read with the test item' }],
    seen: Object.entries(world.crashes).map(([fingerprint, measure]) => ({ fingerprint, measure, title: `Finding ${fingerprint}`,
      detail: `seen ${measure} times with key ${VALUE}`, state: world.version, ...(world.holdsFix ? { holdsFix: true } : {}) })) });
}

// Everything that leaves the engine: tickets filed, comments, pushes (with their commit messages) and pull requests.
const sent = [], logs = [];
let n = 0;
const tracker = { name: 'fake', create: async t => { sent.push(['ticket', t.title, t.body]); return { id: `N-${++n}`, title: t.title, body: t.body, parent: t.parent, blockers: t.blockers ?? [], job: t.job ?? 'build', ...(t.kind ? { kind: t.kind } : {}), ...(t.roles ? { roles: t.roles } : {}) }; },
  comment: async (id, text) => { sent.push(['comment', id, text]); } };
let pr = 40;
const github = {
  tip: async () => 'c0ffee1',
  diff: async a => `\0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nEngine <e@x>\nEngine <e@x>\nFix ${a.ticket}\n\0\0\ndiff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -0,0 +1 @@\n+const a = 1;`,
  push: async a => { sent.push(['push', a.branch]); return a.branch; },
  openPr: async a => { sent.push(['pull request', a.title, a.body]); return `https://github.com/o/r/pull/${++pr}`; },
  mergedIn: async () => ({ commit: 'c0ffee1', version: null }),
};

// One engine start: the database file opened, the agent and the outbound screen as the engine wires them, and a controller.
function engine(file, clock) {
  const db = open(file, { now: () => clock.now });
  const agent = cliAgent({ cmd: 'test-watcher', args: [], output: 'text', run: watcher, secretVaults: ['Test'] }, { secretReader: async ({ item, field }) => (item === ITEM.item && field === ITEM.field ? VALUE : null) });
  const adapters = screened({ agent, tracker, github }, { screen: {}, db });
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters, log: (...a) => logs.push(a) });
  const pass = async (k = 4) => { for (let i = 0; i < k; i++) { await c.tick(); await c.settle(); } };
  return { db, c, pass };
}

test('a test watcher on a moved clock files, asks once across a restart, brings back a doubled skip, reverts, alarms and asks at its date', async () => {
  forget();
  const dir = mkdtempSync(join(tmpdir(), 'of-watcher-')), file = join(dir, 'of.db');
  clock.now = T0;
  try {
    let { db, c, pass } = engine(file, clock);
    db.upsertTicket({ id: 'W', source: 's', job: 'review', intent: 'open', title: 'Watch the crashes', body: BODY('No crash is seen for 30 days') });
    filed(db, 'W');
    const asks = () => db.children('F').filter(t => t.kind === 'gate');
    const openAsks = () => asks().filter(t => db.openQuestion(t.id));
    const askOf = fp => openAsks().find(t => t.body.includes(`Finding: ${fp}`))?.id;
    const finding = fp => db.findings('W').find(f => f.fingerprint === fp);
    const looks = () => db.runsOf('W').filter(r => r.state === 'done').length;
    const later = async (minutes, k) => { clock.now += minutes * MIN; await pass(k); };

    // 1. The first look reads the test item and names its fix outcome F, which does not exist yet: its findings wait. Once F is
    // filed, it is held while the watcher watches, and the next look asks one question for each new finding, under F.
    await pass();
    assert.equal(looks(), 1);
    assert.deepEqual(saw, [VALUE], 'the look read the named test item through the vault reader');
    assert.deepEqual(db.findings('W').map(f => f.state), ['new', 'new']);
    db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix the watched crashes', body: BODY('Each crash the owner picks is fixed') });
    filed(db, 'F');
    await later(LOOK);
    assert.equal(looks(), 2);
    assert.equal(db.runsOf('F').length, 0, 'the fix outcome is held, not reviewed');
    assert.deepEqual(openAsks().map(t => t.parent), ['F', 'F'], 'one question for each new finding, under the fix outcome');
    for (const t of openAsks()) assert.deepEqual(db.openQuestion(t.id).body.choices.map(x => x.label), [FIX_IT, SKIP]);

    // 2. Fix it on crash-a files one fix ticket under F; Skip on crash-b keeps its measure.
    answer(db, askOf('crash-a'), { round: 1, choice: FIX_IT });
    answer(db, askOf('crash-b'), { round: 1, choice: SKIP });
    await pass();
    const fix = finding('crash-a').fix;
    assert.equal(db.ticket(fix)?.parent, 'F', 'the fix ticket is filed under the fix outcome');
    assert.equal(finding('crash-b').state, 'skipped');

    // 3. The engine restarts (the database is closed and opened again). The next look sees the same findings and asks nothing.
    db.close();
    ({ db, c, pass } = engine(file, clock));
    await later(LOOK);
    assert.equal(looks(), 3);
    assert.equal(asks().length, 2, 'no finding is asked twice, also across the restart');
    assert.equal(asks().flatMap(t => db.entries(t.id, 'question')).length, 2, 'no question is raised again');
    assert.deepEqual(db.findings('W').map(f => [f.fingerprint, f.state, f.looks]), [['crash-a', 'fixed', 3], ['crash-b', 'skipped', 3]], 'each finding kept its state and looks across the restart');

    // 4. The fix ticket's build ends with its pull request; the fix outcome stays open while the watcher watches.
    assert.equal(db.ticket(fix).stage, 'done', 'the fix ticket finished');
    assert.ok(db.runsOf(fix).some(r => db.pr(r.id)), 'the fix opened its pull request');
    assert.notEqual(db.ticket('F').stage, 'done', 'the fix outcome stays open after its tickets finish');
    assert.equal(holdReason(db, db.ticket('F'))?.code, 'fixes');

    // 5. crash-b doubles from the measure of its skip: it is asked again.
    world.crashes['crash-b'] = 4;
    await later(LOOK);
    assert.equal(looks(), 4);
    assert.ok(askOf('crash-b'), 'the skipped finding is asked again when its measure doubles');

    // 6. crash-a is still seen on a version that holds the fix: the fix is reverted, and crash-a is asked again.
    world.version = '1.5.0';
    world.holdsFix = true;
    await later(LOOK);
    const revert = db.children('F').find(t => t.title?.startsWith('Revert:'));
    assert.ok(revert, 'a fix after which the finding still shows is reverted');
    assert.deepEqual(db.ticket(revert.id).roles, [REVERT, 'engine'], 'a revert is the engine\'s own ticket');
    assert.ok(askOf('crash-a'), 'and its finding is asked again');
    world.holdsFix = false;
    answer(db, askOf('crash-a'), { round: 1, choice: SKIP });
    answer(db, askOf('crash-b'), { round: 1, choice: SKIP });
    await pass();
    assert.equal(openAsks().length, 0);

    // 7. The looks stop: the engine is down for more than two look intervals. At its start it raises the alarm; a good look closes it.
    const last = clock.now;
    db.close();
    clock.now += 2 * LOOK * MIN + 30 * MIN;
    ({ db, c, pass } = engine(file, clock));
    await c.tick();
    const stopped = db.openQuestion('W');
    assert.ok(stopped?.body.missed, 'the stopped looks raise the alarm');
    assert.match(stopped.body.body, /no look has started since then/);
    await c.settle();
    await pass();
    assert.equal(db.openQuestion('W'), null, 'the good look that follows closes it');
    assert.ok(db.lines('W')[0].at > last);

    // 8. The looks fail for more than one interval: the alarm again, once; a good look closes it.
    world.down = true;
    for (let m = 0; m <= 2 * LOOK + 10; m += 30) await later(30);
    const failing = db.entries('W', 'question').filter(e => e.body?.missed);
    assert.equal(failing.length, 2, 'one more alarm, raised once');
    assert.match(failing[1].body.body, /its looks since then have failed/);
    world.down = false;
    await later(LOOK);
    assert.equal(db.openQuestion('W'), null, 'a good look closes it');

    // 9. At its 30-day date the watcher asks Watch 30 more days or Stop watching, as today.
    clock.now = T0 + 30 * DAY;
    await pass();
    const dated = db.openQuestion('W');
    assert.deepEqual(dated?.body.watch, [1]);
    assert.deepEqual(dated.body.choices.map(x => x.label), [WATCH_MORE, WATCH_STOP]);

    // 10. The test item's value is in no log, commit, ticket, question or pull request body.
    assert.ok(saw.length > 8 && saw.every(v => v === VALUE), 'every look read the test item');
    assert.ok(sent.some(s => s[0] === 'pull request') && sent.some(s => s[0] === 'push'), 'a push and a pull request left');
    db.close();
    // Every row of every table of the database (questions, tickets, run logs and transcripts), the engine's log, and what left.
    const raw = new DatabaseSync(file, { readOnly: true });
    const rows = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .flatMap(({ name }) => raw.prepare(`SELECT * FROM "${name}"`).all().map(r => Object.values(r).map(v => (v instanceof Uint8Array ? Buffer.from(v).toString() : String(v))).join('\t')));
    raw.close();
    const everything = [...rows, ...logs.map(l => l.join(' ')), ...sent.map(s => s.join('\t'))];
    assert.ok(everything.some(x => x.includes(MASK)), 'the watcher printed the value, and it was masked');
    assert.deepEqual(everything.filter(x => x.includes(VALUE)), [], 'the value is nowhere');
  } finally { forget(); rmSync(dir, { recursive: true, force: true }); }
});
