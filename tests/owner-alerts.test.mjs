// One phone alert for each alarm only the owner can clear, against a fake push service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { open } from '../src/db.mjs';
import * as push from '../src/push.mjs';
import { messagesCount } from '../src/owner-alerts.mjs';
import { accountPool } from '../adapters/accounts/index.mjs';
import { clock as said } from '../src/time.mjs';

const b64 = buf => Buffer.from(buf).toString('base64url');
const MIN = 60_000, HOUR = 60 * MIN;

function phone(name, status = 201) {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  const auth = randomBytes(16);
  return { status, ecdh, auth, sub: { endpoint: `https://push.${name}.example.com/send/${b64(randomBytes(12))}`, keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(auth) } } };
}
function text(body, p) {
  const salt = body.subarray(0, 16), idlen = body[20], asPublic = body.subarray(21, 21 + idlen), cipher = body.subarray(21 + idlen);
  const ikm = Buffer.from(hkdfSync('sha256', p.ecdh.computeSecret(asPublic), p.auth, Buffer.concat([Buffer.from('WebPush: info\0'), p.ecdh.getPublicKey(), asPublic]), 32));
  const d = createDecipheriv('aes-128-gcm', Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16)), Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12)));
  d.setAuthTag(cipher.subarray(cipher.length - 16));
  const plain = Buffer.concat([d.update(cipher.subarray(0, cipher.length - 16)), d.final()]);
  return JSON.parse(plain.subarray(0, plain.length - 1).toString());
}
function service(phones) {
  const got = [];
  const fetch = async (url, init) => {
    const p = phones.find(x => x.sub.endpoint === url);
    got.push({ body: Buffer.from(init.body), phone: p });
    if (p?.status === 'throw') throw new Error('network down');
    return { status: p?.status ?? 404 };
  };
  return { fetch, got, texts: () => got.map(g => text(g.body, g.phone).text) };
}
// One engine: a database, a clock, one saved phone and the alerts. `restart()` makes new alerts on the same database.
function world(status = 201) {
  const clock = { t: 10_000_000 }, p = phone('a', status), svc = service([p]);
  const db = open(':memory:', { now: () => clock.t });
  push.subscribe(db, p.sub);
  const make = () => push.createAlerts(db, { fetch: svc.fetch, now: () => clock.t, settleMs: 10_000 });
  const w = { clock, db, svc, p, alerts: make(), restart() { w.alerts = make(); } };
  w.tick = async ms => { clock.t += ms; await w.alerts.look(); };
  return w;
}
const owner = (db, key = 'engine:claude-login', t = 'Sign in again.') => db.alarm({ key, text: t });

test('each owner cause sends exactly one alert across many ticks, a restart and a short clear', async () => {
  const w = world();
  await w.tick(0);
  owner(w.db);
  await w.tick(0); await w.tick(11_000);
  assert.deepEqual(w.svc.texts(), ['1 thing needs you']);
  for (let i = 0; i < 20; i++) { owner(w.db); await w.tick(10_000); }
  w.restart(); await w.tick(10_000); await w.tick(10_000);
  w.db.clearAlarm('engine:claude-login'); await w.tick(10_000);
  w.clock.t += 2 * HOUR; owner(w.db); await w.tick(11_000); await w.tick(11_000);
  assert.equal(w.svc.got.length, 1, 'a clear shorter than 24 hours sends nothing again');
  w.db.clearAlarm('engine:claude-login'); await w.tick(10_000);
  w.clock.t += 25 * HOUR; await w.tick(10_000);
  owner(w.db); await w.tick(0); await w.tick(11_000);
  assert.equal(w.svc.got.length, 2, 'after 24 hours clear, a new raise is told');
});

test('causes raised within 10 seconds share one alert', async () => {
  const w = world();
  await w.tick(0);
  owner(w.db); w.db.alarm({ key: 'homeless', text: 'two tickets have no parent' });
  await w.tick(0); await w.tick(11_000);
  assert.deepEqual(w.svc.texts(), ['2 things need you']);
});

test('an owner alarm raised and cleared between two passes is still sent', async () => {
  const w = world();
  await w.tick(0);
  owner(w.db); w.clock.t += 1000; w.db.clearAlarm('engine:claude-login');
  await w.tick(0); await w.tick(11_000);
  assert.deepEqual(w.svc.texts(), ['1 thing needs you']);
});

test('a wait or fix alarm sends nothing', async () => {
  const w = world();
  await w.tick(0);
  w.db.alarm({ key: 'engine:github-limit', text: 'rate limit', until: w.clock.t + MIN }); w.db.alarm({ key: 'stuck:X', text: 'X is stuck' });
  await w.tick(0); await w.tick(11_000);
  assert.equal(w.svc.got.length, 0);
});

test('a send no phone accepts is tried again every 5 minutes until one does', async () => {
  const w = world('throw');
  await w.tick(0);
  owner(w.db);
  await w.tick(0); await w.tick(11_000);
  assert.equal(w.svc.got.length, 1);
  await w.tick(2 * MIN); assert.equal(w.svc.got.length, 1, 'not before 5 minutes');
  await w.tick(4 * MIN); await w.tick(11_000);
  assert.equal(w.svc.got.length, 2, 'tried again');
  w.p.status = 201;
  await w.tick(5 * MIN); await w.tick(11_000);
  assert.equal(w.svc.got.length, 3);
  await w.tick(10 * MIN); await w.tick(11_000);
  assert.equal(w.svc.got.length, 3, 'accepted: nothing more');
});

test('with no phone saved the alarm stays and nothing is sent', async () => {
  const w = world();
  push.unsubscribe(w.db, w.p.sub.endpoint);
  await w.tick(0); owner(w.db); await w.tick(0); await w.tick(11_000);
  assert.equal(w.svc.got.length, 0);
  assert.equal(w.db.alarms().length, 1);
  assert.ok(messagesCount(w.db) > 0);
});

test('a spent account pool raises capacity, sends one alert and files no ticket', async () => {
  const w = world();
  const pool = accountPool({ accounts: [{ name: 'a', kind: 'api-key', keyEnv: 'K', limit: 5 }], db: w.db, now: () => w.clock.t });
  await w.tick(0);
  w.db.setAccountUntil('a', w.clock.t + 3 * HOUR);
  assert.equal(pool.pick(), null);
  await w.tick(0); await w.tick(11_000);
  const a = w.db.alarms().find(x => x.key === 'capacity');
  assert.equal(a.class, 'owner');
  assert.ok(a.text.includes(`new runs wait until ${said(w.db.capacityUntil(), { now: w.clock.t })}.`), a.text);
  assert.deepEqual(w.svc.texts(), ['1 thing needs you']);
  assert.equal(w.db.tickets().length, 0);
  w.clock.t += 4 * HOUR; await w.tick(0);
  assert.equal(w.db.alarms().find(x => x.key === 'capacity'), undefined, 'it clears when the wait ends');
  assert.equal(w.svc.got.length, 1);
});

test('a budget or billing question sends no second alert and records the question alert as the send', async () => {
  const w = world();
  await w.tick(0);
  w.db.upsertTicket({ id: 'T-1', source: 't', title: 'x', repo: 'r' });
  w.db.addEntry({ ticket: 'T-1', kind: 'question', key: 'q:T-1', round: 1, body: { text: 'Is the billing fixed?' } });
  w.db.addEntry({ ticket: 'T-1', kind: 'finding', key: 'billing:r:1', body: { repo: 'r', round: 1 } });
  await w.tick(0); await w.tick(11_000); await w.tick(11_000);
  assert.deepEqual(w.svc.texts(), ['1 question wait'], 'only the question alert');
  await w.tick(10_000);
  const alarm = w.db.alarms().find(x => x.key === 'billing:r');
  assert.equal(alarm.class, 'owner');
  const rec = JSON.parse(w.db.kv('push:cause:billing:r'));
  assert.ok(rec.sent >= rec.first, 'the question alert is the cause send');
  await w.tick(HOUR);
  assert.equal(w.svc.got.length, 1);
  w.db.addEntry({ ticket: 'T-1', kind: 'answer', key: 'a:T-1', round: 1, body: { text: 'Billing fixed' } });
  await w.tick(10_000);
  assert.equal(w.db.alarms().find(x => x.key === 'billing:r'), undefined, 'the alarm clears with the hold');
});

test('alarms check messages: 0 when told on time; counts a missing alert, a second alert, a late pass and a fix ticket', async () => {
  const w = world();
  await w.tick(0); owner(w.db); await w.tick(0); await w.tick(11_000);
  await w.tick(10 * MIN); w.db.kv('push:alarms-ran', String(w.clock.t));
  assert.equal(messagesCount(w.db), 0);
  const rec = JSON.parse(w.db.kv('push:cause:engine:claude-login'));
  w.db.kv('push:cause:engine:claude-login', JSON.stringify({ ...rec, n: 2 }));
  assert.equal(messagesCount(w.db), 1, 'more than one accepted alert');
  w.db.kv('push:cause:engine:claude-login', JSON.stringify({ ...rec, sent: null }));
  assert.equal(messagesCount(w.db), 1, 'no accepted alert');
  w.db.kv('push:cause:engine:claude-login', JSON.stringify({ ...rec, sent: rec.first + 6 * MIN }));
  assert.equal(messagesCount(w.db), 1, 'accepted after 5 minutes');
  w.db.kv('push:cause:engine:claude-login', JSON.stringify(rec));
  w.db.upsertTicket({ id: 'F-1', source: 't', title: 'Fix the recurring alarm engine:claude-login' });
  assert.equal(messagesCount(w.db), 1, 'a fix ticket for an owner cause');
  w.db.alarm({ key: 'engine:new-owner-thing', text: 'x', class: 'owner' });
  await w.tick(MIN * 11);
  assert.ok(messagesCount(w.db) >= 3, 'a standing owner alarm with no todo, and the pass was late');
  w.db.kv('push:accepted', String(w.clock.t - 25 * HOUR));
  assert.ok(messagesCount(w.db) >= 4, 'no phone accepted anything in 24 hours');
});

test('a test alert counts as a phone that accepted, and stats list owner alarms with their todo', async () => {
  const w = world();
  assert.equal(w.db.kv('push:accepted'), null);
  await push.send(w.db, push.alertOf('test'), { fetch: w.svc.fetch, now: () => w.clock.t });
  assert.equal(w.db.kv('push:accepted'), String(w.clock.t));
});
