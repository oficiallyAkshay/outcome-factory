// The typed proof (src/proof-typed.mjs): the record, its validator, check-ins and the four states, all pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proofFaults, proofState, proofChanges, checkInOf, meets, SOURCES, UNITS, EVENTS, STATES, typedView } from '../src/proof-typed.mjs';

process.env.TZ = 'UTC'; // clock texts are in the machine's zone (src/time.mjs)

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000, T0 = Date.UTC(2026, 11, 20, 9);
const FIELDS = {
  'pull-request': { repo: 'acme/app', number: 12 },
  'ci-check': { repo: 'acme/app', workflow: 'gate', branch: 'main' },
  'github-query': { repo: 'acme/app', query: 'repos/acme/app/releases/latest' },
  'web-page': { url: 'https://example.com/status', read: 'the uptime figure' },
  file: { path: 'logs/run.log', read: 'the count of lines that say done' },
  command: { command: 'df -k /', read: 'the percent free' },
  'board-query': { query: 'open tickets with no repo label' },
  metric: { provider: 'posthog', name: 'app opened' },
  'judged-text': { text: 'the README first screen', question: 'does it say what the tool does?' },
};
const proof = (over = {}) => ({
  target: { comparison: '>=', number: 1, unit: 'count' },
  window: null,
  trigger: { type: 'event', event: 'pr-merged' },
  source: { type: 'metric', ...FIELDS.metric, select: 'field:count' },
  readOn: 'anywhere',
  ...over,
});
const fields = p => proofFaults(p, { machines: ['dev Mac'] }).map(f => f.field);
const v = (min, value) => ({ value, made: T0 + min * MIN });

test('a complete proof of each source type is valid, and a file or command needs a named machine', () => {
  assert.deepEqual(Object.keys(SOURCES).sort(), Object.keys(FIELDS).sort(), 'every source type has a case here');
  for (const [type, f] of Object.entries(FIELDS)) {
    const readOn = SOURCES[type].local ? 'dev Mac' : 'anywhere';
    assert.deepEqual(proofFaults(proof({ source: { type, ...f }, readOn }), { machines: ['dev Mac'] }), [], type);
  }
  assert.deepEqual(fields(proof({ source: { type: 'file', ...FIELDS.file, select: 'field:count' } })), ['readOn']);
  assert.deepEqual(fields(proof({ source: { type: 'command', ...FIELDS.command, select: 'number' }, readOn: 'build box' })), ['readOn'], 'a machine not in the settings');
});

test('each missing source field is named, and a field of another type is wrong', () => {
  for (const [type, f] of Object.entries(FIELDS)) {
    for (const k of Object.keys(f)) {
      const { [k]: _, ...rest } = f;
      assert.ok(fields(proof({ source: { type, ...rest }, readOn: 'dev Mac' })).includes(`source.${k}`), `${type} without ${k}`);
    }
  }
  assert.deepEqual(fields(proof({ source: { type: 'metric', ...FIELDS.metric, url: 'https://x', select: 'field:count' } })), ['source.url']);
  assert.deepEqual(fields(proof({ source: { type: 'rumour' } })), ['source.type']);
  assert.deepEqual(fields(proof({ source: { type: 'pull-request', repo: 'acme/app', number: 0, select: 'field:count' } })), ['source.number']);
});

test('a proof with a missing field fails validation with that field named', () => {
  for (const k of ['target', 'window', 'trigger', 'source', 'readOn']) {
    const { [k]: _, ...rest } = proof();
    const faults = proofFaults(rest);
    assert.deepEqual(faults.map(f => f.field), [k], `without ${k}`);
    assert.match(faults[0].reason, /missing/);
  }
  assert.deepEqual(fields(proof({ extra: 1 })), ['extra']);
  assert.deepEqual(proofFaults(null).map(f => f.field), ['proof']);
});

test('both target shapes, and every unit', () => {
  assert.deepEqual(fields(proof({ target: 'yes' })), []);
  for (const unit of UNITS) assert.deepEqual(fields(proof({ target: { comparison: '<', number: 5, unit } })), [], unit);
  assert.deepEqual(fields(proof({ target: { comparison: '<', number: 5 } })), ['target.unit']);
  assert.deepEqual(fields(proof({ target: { comparison: '~', number: 'x', unit: 'furlongs' } })), ['target.comparison', 'target.number', 'target.unit']);
  assert.deepEqual(fields(proof({ target: { comparison: '>=', number: 120, unit: 'percent' } })), ['target.number']);
  assert.deepEqual(fields(proof({ target: { comparison: '>=', number: -1, unit: 'bytes' } })), ['target.number']);
  assert.deepEqual(fields(proof({ target: 'no' })), ['target']);
  for (const unit of UNITS) {
    const p = proof({ target: { comparison: '<=', number: 10, unit } });
    assert.equal(proofState(p, [v(0, 10)], T0).state, 'met', unit);
    assert.equal(proofState(p, [v(0, 11)], T0).state, 'waiting', unit);
  }
});

test('a window needs a whole count, a unit and its reason; a trigger is a clock or a known event', () => {
  assert.deepEqual(fields(proof({ window: { count: 3, unit: 'days', reason: 'a weekend' } })), []);
  assert.deepEqual(fields(proof({ window: { count: 3, unit: 'days' } })), ['window.reason']);
  assert.deepEqual(fields(proof({ window: { count: 0, unit: 'weeks', reason: 'x' } })), ['window.count', 'window.unit']);
  for (const trigger of [{ type: 'clock', every: 5, unit: 'minutes' }, { type: 'clock', at: '09:00' }, { type: 'clock', at: '06:30', day: 'Monday' }]) {
    assert.deepEqual(fields(proof({ trigger })), [], JSON.stringify(trigger));
  }
  for (const event of EVENTS) {
    const trigger = { type: 'event', event, ...(event === 'proof-met' ? { line: 'tests-pass' } : {}) };
    assert.deepEqual(fields(proof({ trigger })), [], event);
  }
  assert.deepEqual(fields(proof({ trigger: { type: 'event', event: 'proof-met' } })), ['trigger.line']);
  assert.deepEqual(fields(proof({ trigger: { type: 'event', event: 'deploy' } })), ['trigger.event']);
  assert.deepEqual(fields(proof({ trigger: { type: 'clock', every: 2, unit: 'weeks' } })), ['trigger.unit']);
  assert.deepEqual(fields(proof({ trigger: { type: 'clock', at: '25:00', day: 'Funday' } })), ['trigger.at', 'trigger.day']);
  assert.deepEqual(fields(proof({ trigger: { type: 'cron' } })), ['trigger.type']);
});

test('the three states are the only states', () => assert.deepEqual(STATES, ['locked', 'waiting', 'met']));

test('no window: one check-in that meets the target meets the proof', () => {
  const p = proof({ target: 'yes' });
  assert.equal(proofState(p, [], T0).state, 'waiting');
  assert.equal(proofState(p, [v(0, false)], T0).state, 'waiting');
  assert.deepEqual(proofState(p, [v(0, false), v(5, true)], T0 + HOUR), { state: 'met', at: T0 + 5 * MIN, reason: 'met by the check-in made 9:05 AM on 20 Dec' });
  assert.equal(proofState(p, [v(5, true)], T0).state, 'waiting', 'a check-in made after now is not counted');
  assert.equal(meets('yes', 1), false, 'a number does not meet a yes target');
  assert.equal(meets({ comparison: '=', number: 1, unit: 'count' }, true), false);
});

test('a window holds when the target is met from the first check-in to one a window later', () => {
  const p = proof({ target: { comparison: '=', number: 0, unit: 'count' }, window: { count: 2, unit: 'hours', reason: 'two runs' } });
  assert.equal(proofState(p, [v(0, 0), v(60, 0)], T0 + DAY).state, 'waiting', 'one hour of two');
  assert.equal(proofState(p, [v(0, 0), v(60, 0)], T0 + DAY).reason, 'held since 9:00 AM on 20 Dec, until 11:00 AM on 20 Dec');
  assert.equal(proofState(p, [v(0, 0), v(60, 0), v(120, 0)], T0 + DAY).state, 'met');
});

test('a miss breaks the window, and the next check-in that meets starts it again', () => {
  const p = proof({ target: { comparison: '=', number: 0, unit: 'count' }, window: { count: 2, unit: 'hours', reason: 'two runs' } });
  const broken = [v(0, 0), v(60, 3), v(120, 0)];
  assert.deepEqual(proofState(p, broken, T0 + DAY), { state: 'waiting', at: T0 + 120 * MIN, reason: 'held since 11:00 AM on 20 Dec, until 1:00 PM on 20 Dec', waitsOn: 'window' });
  assert.equal(proofState(p, [...broken, v(240, 0)], T0 + DAY).state, 'met');
});

test('skipped and unread check-ins never count for or against the target', () => {
  const p = proof({ target: { comparison: '=', number: 0, unit: 'count' }, window: { count: 2, unit: 'hours', reason: 'two runs' } });
  const gaps = [v(0, 0), { skipped: 'stream paused', made: T0 + 60 * MIN }, { unread: 'the log is missing', made: T0 + 90 * MIN }, v(120, 0)];
  assert.equal(proofState(p, gaps, T0 + DAY).state, 'met', 'a gap does not break the window');
  assert.equal(proofState(proof({ target: 'yes' }), [{ skipped: 'stream paused', made: T0 }, { unread: 'gone', made: T0 }], T0).state, 'waiting', 'nor meets it');
  assert.deepEqual(checkInOf({ skipped: 'stream paused', made: T0 }), { kind: 'skipped', reason: 'stream paused', made: T0 });
  assert.deepEqual(checkInOf({ unread: 'gone', made: T0 }), { kind: 'unread', reason: 'gone', made: T0 });
  assert.deepEqual(checkInOf({ value: 4, made: T0 }), { kind: 'value', value: 4, made: T0 });
});

test('a sample row stored before the rename reads as a check-in', () => {
  assert.deepEqual(checkInOf({ line: 'x', value: 2, source: 'report', made: T0, got: T0 + DAY }), { kind: 'value', value: 2, made: T0 });
  assert.deepEqual(checkInOf({ line: 'x', value: null, source: 'report', made: T0, unread: true, reason: 'the folder is empty' }), { kind: 'unread', reason: 'the folder is empty', made: T0 });
  assert.equal(checkInOf({ value: null, made: T0 }), null);
  assert.equal(checkInOf({ value: 1 }), null);
});

test('locked wins; no date turns a proof red: it waits, and says on what', () => {
  const p = proof();
  assert.equal(proofState(p, [v(0, 5)], T0 + HOUR, { locked: true }).state, 'locked');
  assert.equal(proofState(p, [v(0, 0)], T0 + HOUR).waitsOn, 'target');
  assert.equal(proofState(p, [], T0).waitsOn, 'first-check');
  assert.deepEqual(proofState(p, [v(0, 0)], T0 + 100 * DAY, { due: T0 + DAY }), { state: 'waiting', reason: 'no check-in has met the target yet', waitsOn: 'target' });
  assert.equal(proofState(p, [v(0, 1)], T0 + 2 * DAY).state, 'met', 'a met proof stays met');
  for (const old of ['not met', 'late', 'failed', 'checking', 'needs proof']) assert.ok(!STATES.includes(old), old);
});

test('a line past its date reads waiting in the view, never not met', () => {
  const view = typedView({ proof: proof(), state: 'open', due: T0, samples: [v(0, 0)] }, T0 + 100 * DAY);
  assert.equal(view.state, 'waiting');
});

test('kind and items are optional reader fields: no edit, and a fault names what is wrong', () => {
  const metric = select => ({ type: 'metric', ...FIELDS.metric, select });
  const items = { path: 'rows', name: 'title', ok: 'done' };
  for (const kind of ['count', 'streak', 'list', 'before-after']) assert.deepEqual(fields(proof({ kind })), [], kind);
  assert.deepEqual(fields(proof({ kind: 'pie' })), ['kind']);
  assert.deepEqual(fields(proof({ source: metric('count:rows'), items })), []);
  assert.deepEqual(fields(proof({ source: metric('field:n'), items: { ...items, path: '', is: 'closed', url: 'link' } })), []);
  assert.deepEqual(fields(proof({ items: 'rows' })), ['items']);
  assert.deepEqual(fields(proof({ items: { name: 1, extra: 'x', is: '' } })), ['items.extra', 'items.path', 'items.name', 'items.ok', 'items.is']);
  const command = select => proof({ source: { type: 'command', command: 'x', read: 'y', ...(select ? { select } : {}) }, readOn: 'dev Mac', items });
  for (const p of [command('number'), command('match:^ok'), command(null), proof({ source: { type: 'judged-text', ...FIELDS['judged-text'] }, target: 'yes', items })]) {
    const [fault] = proofFaults(p, { machines: ['dev Mac'] });
    assert.equal(fault.field, 'items');
    assert.match(fault.reason, /print JSON and use field:<path> or count:<path>/);
  }
  assert.deepEqual(proofChanges(proof(), proof({ kind: 'list', items })), [], 'no edit');
});

test('a check-in carries its items through checkInOf and the view', () => {
  const items = [{ name: 'a', ok: false }];
  assert.deepEqual(checkInOf({ value: 1, made: T0, items, itemsCut: 2 }), { kind: 'value', value: 1, made: T0, items, itemsCut: 2 });
  assert.deepEqual(typedView({ proof: proof(), samples: [{ value: 1, made: T0, items }] }, T0 + DAY).checkIns[0].items, items);
});

test('a github-query names a repository or an owner scope, never both, and with the engine\'s repositories given a bare unknown name is refused', () => {
  const q = source => proof({ source: { type: 'github-query', query: 'is:pr user:someone', ...source, select: 'field:count' } });
  assert.deepEqual(fields(q({ owner: 'someone' })), [], 'an owner scope with no repository');
  assert.deepEqual(fields(q({ owner: 'some-org', repo: 'some-org/app' })), ['source.owner'], 'not both');
  assert.deepEqual(fields(q({})), ['source.repo'], 'one of them is needed');
  assert.deepEqual(fields(q({ owner: 'someone/app' })), ['source.owner'], 'an owner is not owner/name');
  assert.deepEqual(fields(q({ repo: 'a/b/c' })), ['source.repo']);
  const known = source => proofFaults(q(source), { repos: ['web'] }).map(f => f.field);
  assert.deepEqual(known({ repo: 'web' }), []);
  assert.deepEqual(known({ repo: 'someone/app' }), []);
  assert.deepEqual(known({ repo: 'someone' }), ['source.repo'], 'an unknown bare name');
  assert.deepEqual(proofFaults(proof({ source: { type: 'pull-request', repo: 'nameless', number: 3, select: 'field:count' } }), { repos: ['web'] }).map(f => f.field), ['source.repo']);
});

test('a check-in in the API view carries when the engine stored it, beside the time of the data it read', () => {
  const proof = { target: 'yes', window: null, trigger: { type: 'event', event: 'release-published' }, source: { type: 'github-query', repo: 'o/a', query: 'releases', select: 'field:count' }, readOn: 'anywhere' };
  const v = typedView({ proof, samples: [{ value: 1, made: 1_000, got: 54_000 }, { value: 1, made: 2_000 }] }, 60_000);
  assert.deepEqual(v.checkIns.map(c => [c.made, c.got]), [[1_000, 54_000], [2_000, undefined]]);
});
