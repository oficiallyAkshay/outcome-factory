// The record of a setup up to its first real release (src/npm-publish.mjs). The packages, repositories and versions here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { record, noteAsked, recordsOf, advanceSteps, TWO_DAYS } from '../src/npm-setup.mjs';
import { settle, noticeLate, passPublished, LATE_MS } from '../src/npm-publish.mjs';
import { STEPS } from '../src/npm-run.mjs';
import { npmRead } from '../adapters/npm.mjs';

const PKG = 'acme-widgets', FIELDS = { package: PKG, repo: 'acme/widgets', workflow: 'release.yml', environment: '' }, H = 3_600_000;
const T0 = 1_800_000_000_000;
const world = (ticket = 'T-1', body = {}) => {
  const clock = { t: T0 }, db = open(':memory:', { now: () => clock.t });
  db.upsertTicket({ id: ticket, source: 'local', title: ticket, job: 'build', repo: 'widgets' });
  record(db, ticket, PKG, { state: 'running', startedAt: clock.t, fields: FIELDS, ...body });
  noteAsked(db, ticket, PKG);
  return { db, clock };
};
// Every step finishes after the press, one hour apart; the last row is set up.
const finish = ({ db, clock }, skip = {}) => {
  for (const s of STEPS) { clock.t += H; advanceSteps(db, PKG, { step: s, state: s === 'release' ? 'set-up' : 'running', ...(skip[s] ? { skipped: true } : {}) }); }
  return recordsOf(db, PKG).at(-1).steps.trust.at;
};
const ver = (version, at, publishedBy = 'trusted-publisher', repository = 'acme/widgets') => ({ version, at, publishedBy, repository });
const reg = versions => async () => ({ found: true, versions });
const last = w => recordsOf(w.db, PKG).at(-1);

test('published is written after a real version appears, and not for the placeholder alone', async () => {
  const w = world(), trustAt = finish(w);
  assert.equal(last(w).state, 'set-up');
  assert.deepEqual(await settle(w.db, PKG, { registry: reg([ver('0.0.0', T0 + 2 * H, 'user')]) }), { state: 'set-up', via: 'card' });
  assert.deepEqual(await settle(w.db, PKG, { registry: reg([ver('0.0.0', T0 + 2 * H, 'trusted-publisher')]) }), { state: 'set-up', via: 'card' }, 'even a trusted placeholder');
  assert.equal(last(w).state, 'set-up');
  w.clock.t += 3 * H;
  assert.deepEqual(await settle(w.db, PKG, { registry: reg([ver('0.0.0', T0 + 2 * H, 'user'), ver('1.0.0', trustAt + H)]) }), { state: 'published', via: 'card' });
  const rec = last(w);
  assert.equal(rec.state, 'published'); assert.equal(rec.version, '1.0.0'); assert.equal(rec.publishedAt, w.clock.t); assert.equal(rec.via, 'card');
  assert.ok(rec.startedAt && rec.setUpAt && STEPS.every(s => rec.steps[s].at), 'the time of each step is kept');
});

test('a setup by hand, a setup finished by hand, a version published by hand and a test setup do not count', async () => {
  const real = [ver('1.0.0', T0 + 10 * H)];
  // a setup by hand
  const hand = world('T-1', { via: 'hand' }); finish(hand);
  await settle(hand.db, PKG, { registry: reg(real) });
  assert.equal(last(hand).state, 'set-up'); assert.equal(last(hand).via, 'hand');
  // a version a person published, and one from another repository
  const person = world(); finish(person);
  await settle(person.db, PKG, { registry: reg([ver('1.0.0', T0 + 10 * H, 'user'), ver('1.0.1', T0 + 10 * H, 'trusted-publisher', 'other/repo')]) });
  assert.equal(last(person).state, 'set-up'); assert.equal(last(person).via, 'card');
  // a version older than the trusted publisher of the setup
  const old = world(); finish(old);
  await settle(old.db, PKG, { registry: reg([ver('1.0.0', T0 + 1)]) });
  assert.equal(last(old).state, 'set-up');
  // a setup finished by hand: the trusted publisher was there before (the step is skipped), or a step never finished before the release
  const skipped = world(); finish(skipped, { trust: true });
  await settle(skipped.db, PKG, { registry: reg(real) });
  assert.equal(last(skipped).state, 'set-up'); assert.equal(last(skipped).via, 'hand');
  const half = world(); advanceSteps(half.db, PKG, { step: 'check', state: 'failed', failed: { step: 'sign-in', reason: 'made-up' } });
  await settle(half.db, PKG, { registry: reg(real) });
  assert.equal(last(half).state, 'failed'); assert.equal(last(half).via, 'hand');
  // a test setup and a planted one are never a card
  const test = world('press-test'); assert.equal(last(test).via, 'hand');
  const planted = world('planted-pages'); finish(planted);
  await settle(planted.db, PKG, { registry: reg(real) });
  assert.equal(last(planted).state, 'set-up');
  const forged = world('press-test'); finish(forged);
  forged.db.addEntry({ ticket: 'press-test', kind: 'npm-setup', key: `npm-setup:record:${PKG}:99`, body: { package: PKG, via: 'card', state: 'set-up', startedAt: T0, fields: FIELDS, steps: last(forged).steps } });
  await settle(forged.db, PKG, { registry: reg(real) });
  assert.notEqual(last(forged).state, 'published', 'a card row planted on a test ticket is never published');
  // a step that finished before the press
  const early = world('T-1', { startedAt: T0 + 100 * H }); finish(early);
  await settle(early.db, PKG, { registry: reg([ver('1.0.0', T0 + 120 * H)]) });
  assert.equal(last(early).state, 'set-up');
});

test('a registry that cannot be read is unread, not a missing release', async () => {
  const w = world(); finish(w);
  await assert.rejects(settle(w.db, PKG, { registry: async () => { throw new Error('made-up outage'); } }), /made-up outage/);
  assert.equal(last(w).state, 'set-up');
  const logs = [];
  await passPublished(w.db, { registry: async () => { throw new Error('made-up outage'); }, log: m => logs.push(m) });
  assert.match(logs[0], /not read/);
  assert.equal(last(w).state, 'set-up');
});

test('the notice at 36 hours with no release says so once on each ticket that waits, before npm ends the publisher', () => {
  const w = world(); w.db.upsertTicket({ id: 'T-2', source: 'local', title: 'T-2', job: 'build', repo: 'widgets' }); noteAsked(w.db, 'T-2', PKG);
  const trustAt = finish(w), notes = t => w.db.entries(t, 'note').filter(n => /trusted publisher/.test(n.body.text));
  w.clock.t = trustAt + LATE_MS - 1;
  assert.deepEqual(noticeLate(w.db, PKG), []);
  assert.equal(notes('T-1').length, 0);
  w.clock.t = trustAt + LATE_MS;
  assert.deepEqual(noticeLate(w.db, PKG).sort(), ['T-1', 'T-2']);
  assert.match(notes('T-1')[0].body.text, /36 hours ago and no release followed.*about 12 hours are left/);
  assert.ok(LATE_MS < TWO_DAYS);
  w.clock.t += H; noticeLate(w.db, PKG);
  assert.equal(notes('T-1').length, 1, 'said once');
  // a published record and a package that is not set up need no notice
  const done = world(); const at = finish(done); done.clock.t += 3 * H;
  return settle(done.db, PKG, { registry: reg([ver('1.0.0', at + H)]) }).then(() => { done.clock.t = at + 40 * H; assert.deepEqual(noticeLate(done.db, PKG), []); });
});

test('the registry reader gives each version with its time, who published it and from which repository', async () => {
  const doc = { 'dist-tags': { latest: '1.0.0' }, time: { '0.0.0': '2027-01-01T00:00:00.000Z', '1.0.0': '2027-01-03T00:00:00.000Z' },
    versions: { '0.0.0': { _npmUser: { name: 'maker' }, repository: { url: 'git+https://github.com/acme/widgets.git' } }, '1.0.0': { _npmUser: { name: 'GitHub Actions', trustedPublisher: { id: 'github' } }, repository: { url: 'git+https://github.com/acme/widgets.git' } } } };
  const seen = await npmRead({ fetchFn: async () => ({ ok: true, status: 200, json: async () => doc }) }).registry(PKG);
  assert.deepEqual(seen.versions.map(v => [v.version, v.publishedBy, v.repository, v.at]), [['0.0.0', 'user', 'acme/widgets', Date.parse('2027-01-01T00:00:00.000Z')], ['1.0.0', 'trusted-publisher', 'acme/widgets', Date.parse('2027-01-03T00:00:00.000Z')]]);
  assert.equal(seen.latest.publishedBy, 'trusted-publisher');
});
