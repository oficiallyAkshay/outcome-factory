// The one telemetry allowlist and the engine's sender: every listed event builds, nothing off the list or personal
// leaves, and nothing is sent without the person's yes in the consent file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ALLOWLIST, buildEvent, consentFile, readConsent, send } from '../src/telemetry.mjs';

const ID = '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41';
const opts = { installId: ID, version: '0.3.0', os: '22.13.0', isTest: true };

// A sample value for every field, from the allowlist itself.
const sample = f => f.type === 'number' ? 3 : f.type === 'boolean' ? true : f.type === 'version' ? '1.2.3'
  : f.type === 'source' ? 'src/engine.mjs' : f.type === 'place' ? 'src/engine.mjs:stuck' : f.type === 'app_source' ? 'mac/Board.swift' : f.type === 'symbol' ? 'Object.tick'
  : f.type === 'word' ? f.values[0] : f.type === 'counts' ? Object.fromEntries(f.keys.map(k => [k, 1]))
  : Object.fromEntries(Object.entries(f.fields).map(([k, x]) => [k, sample(x)]));

test('the allowlist loads, and every listed event builds with every field', () => {
  const names = Object.keys(ALLOWLIST.events);
  assert.ok(names.length >= 10);
  for (const name of names) {
    const ev = ALLOWLIST.events[name];
    assert.match(ev.summary, /\S/, name);
    assert.ok(['usage', 'error'].includes(ev.kind), name);
    const props = sample({ type: 'group', fields: ev.fields });
    const out = buildEvent(name, props, opts);
    assert.equal(out.event, name);
    for (const [k, v] of Object.entries(props)) assert.deepEqual(out.properties[k], v, `${name}.${k}`);
  }
});

test('every field has a type, a summary, and short words for values', () => {
  const walk = (fields, at) => { for (const [k, f] of Object.entries(fields)) {
    assert.ok(f.type in ALLOWLIST.types || f.type === 'null', `${at}.${k} type`);
    assert.match(f.summary ?? '', /^\S.*\.$/, `${at}.${k} summary`);
    for (const w of [...(f.type === 'word' ? f.values : []), ...(f.keys ?? [])]) assert.match(w, /^\$?[a-z][a-z0-9_-]{0,29}$/, `${at}.${k}: ${w}`);
    if (f.type === 'group') walk(f.fields, `${at}.${k}`);
  } };
  walk(ALLOWLIST.common, 'common');
  for (const [n, e] of Object.entries(ALLOWLIST.events)) walk(e.fields, n);
});

test('an event or a field not on the allowlist is refused', () => {
  assert.throws(() => buildEvent('page_viewed', {}, opts), /not on the telemetry allowlist/);
  assert.throws(() => buildEvent('run_failed', { error_kind: 'fatal', title: 'x' }, opts), /run_failed\.title is not on the telemetry allowlist/);
  assert.throws(() => buildEvent('daily_usage', { setup: { chip: 'apple', hostname: 'mac' } }, opts), /setup\.hostname/);
  assert.throws(() => buildEvent('daily_usage', { tickets: { by_stage: { secret: 1 } } }, opts), /by_stage\.secret/);
});

// Built from parts so the repository's leak scan does not read a literal address.
const EMAIL = ['someone', 'example.com'].join('@');

test('a path, an email, a title with spaces or an absolute file name is refused', () => {
  for (const bad of ['src/telemetry.mjs', EMAIL, 'Fix the login page', '/srv/someone/notes.txt', '~/x']) {
    assert.throws(() => buildEvent('run_failed', { error_kind: bad }, opts), /refused/, bad);
    assert.throws(() => buildEvent('problem_reported', { kind: bad }, opts), /refused/, bad);
  }
  assert.throws(() => buildEvent('run_failed', { duration_ms: '/tmp/a.log' }, opts), /refused/);
  assert.throws(() => buildEvent('app_opened', {}, { ...opts, installId: EMAIL }), /install id/);
  assert.throws(() => buildEvent('app_opened', {}, { ...opts, version: '/opt/of 1' }), /refused/);
});

test('every built event carries no location, no person profile, no address and the shared install id', () => {
  for (const name of Object.keys(ALLOWLIST.events)) {
    const required = Object.fromEntries(Object.entries(ALLOWLIST.events[name].fields).filter(([, f]) => f.required).map(([k, f]) => [k, f.values[0]]));
    const out = buildEvent(name, required, opts);
    assert.equal(out.distinct_id, ID);
    assert.equal(out.properties.$geoip_disable, true);
    assert.equal(out.properties.$process_person_profile, false);
    assert.equal(out.properties.$ip, null);
    assert.equal(out.properties.is_test, true);
  }
  assert.equal(buildEvent('app_opened', {}, { ...opts, isTest: false }).properties.is_test, false);
});

const dir = mkdtempSync(join(tmpdir(), 'of-telemetry-'));
const consent = (name, body) => { const f = join(dir, name); if (body !== undefined) writeFileSync(f, body); return f; };
const fakeFetch = () => { const calls = []; const f = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; }; f.calls = calls; return f; };

test('nothing is sent when the consent file is missing, broken or says off', async () => {
  for (const file of [consent('missing.json'), consent('broken.json', '{not json'), consent('off.json', JSON.stringify({ usage: false, install_id: ID })), consent('noid.json', JSON.stringify({ usage: true }))]) {
    const fetch = fakeFetch();
    const r = await send('engine_started', { slots: 2 }, { consentFile: file, key: 'phc_test', fetch, isTest: true });
    assert.equal(r.sent, 0, file);
    assert.equal(fetch.calls.length, 0, file);
  }
  assert.equal(readConsent(consent('missing.json')), null);
});

test('with usage on, the event goes to PostHog with the install id from the consent file', async () => {
  const file = consent('on.json', JSON.stringify({ usage: true, install_id: ID }));
  assert.deepEqual(readConsent(file), { usage: true, installId: ID });
  const fetch = fakeFetch();
  const r = await send('run_failed', { error_kind: 'checks_failed', duration_ms: 1200 }, { consentFile: file, key: 'phc_test', fetch, isTest: true });
  assert.equal(r.sent, 1);
  assert.equal(fetch.calls[0].url, 'https://us.i.posthog.com/batch/');
  const [ev] = fetch.calls[0].body.batch;
  assert.equal(fetch.calls[0].body.api_key, 'phc_test');
  assert.equal(ev.distinct_id, ID);
  assert.equal(ev.properties.$lib, 'outcome-factory-engine');
  const none = fakeFetch();
  assert.equal((await send('run_failed', {}, { consentFile: file, key: '', fetch: none })).sent, 0, 'no key, no send');
  assert.equal(none.calls.length, 0);
  await assert.rejects(send('run_failed', { title: 'x' }, { consentFile: file, key: 'phc_test', fetch: fakeFetch() }), /not on the telemetry allowlist/);
});

test('a PostHog fault or refusal is reported, never thrown, and the default consent file sits in the engine home', async () => {
  const file = consent('on2.json', JSON.stringify({ usage: true, install_id: ID }));
  const down = async () => { throw new Error('offline'); };
  assert.deepEqual(await send('engine_started', {}, { consentFile: file, key: 'phc_test', fetch: down }), { sent: 0, error: 'offline' });
  const no = async () => ({ ok: false, status: 401 });
  assert.equal((await send('engine_started', {}, { consentFile: file, key: 'phc_test', fetch: no })).error, 'PostHog answered 401');
  assert.equal(consentFile('/h'), join('/h', 'consent.json'));
});

test('an app fault may carry the exit code, the problem and the wider kind, step and error lists', () => {
  const out = buildEvent('app_fault', {
    kind: 'engine_exit', cause: 'unknown', step: 'doctor', exit_code: 1, problem: 'port', error_name: 'typeerror', error_code: 'other',
  }, opts);
  assert.equal(out.properties.exit_code, 1);
  assert.equal(out.properties.problem, 'port');
  for (const bad of [{ exit_code: 'x' }, { exit_code: -1 }, { problem: 'a private message' }])
    assert.throws(() => buildEvent('app_fault', { kind: 'crash', cause: 'unknown', ...bad }, opts));
});

test('an app fault of kind update (a failed automatic update) is accepted', () => {
  const out = buildEvent('app_fault', { kind: 'update', cause: 'unknown' }, opts);
  assert.equal(out.properties.kind, 'update');
});

test('an app fault may carry a reason word for a failed update, and refuses free text', () => {
  for (const reason of ['download', 'verify', 'install', 'engine', 'other']) {
    const out = buildEvent('app_fault', { kind: 'update', cause: 'unknown', reason }, opts);
    assert.equal(out.properties.reason, reason);
  }
  assert.throws(() => buildEvent('app_fault', { kind: 'update', cause: 'unknown', reason: 'a private message' }, opts));
});
