// Alerts to the phone: web push against a fake push service (an injected fetch that keeps each request and decrypts its body with
// the phone's own key, written here by the RFC 8291 steps and not by the engine's code).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import * as push from '../src/push.mjs';

const b64 = buf => Buffer.from(buf).toString('base64url');

// A phone: its own keys, and the subscription the browser would give.
function phone(name, status = 201) {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  const auth = randomBytes(16);
  return { status, ecdh, auth, sub: { endpoint: `https://push.${name}.example.com/send/${b64(randomBytes(12))}`, keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(auth) } } };
}

// What the phone reads: the aes128gcm record opened with the phone's private key.
function open_(body, p) {
  const salt = body.subarray(0, 16), idlen = body[20], asPublic = body.subarray(21, 21 + idlen), cipher = body.subarray(21 + idlen);
  const ikm = Buffer.from(hkdfSync('sha256', p.ecdh.computeSecret(asPublic), p.auth, Buffer.concat([Buffer.from('WebPush: info\0'), p.ecdh.getPublicKey(), asPublic]), 32));
  const d = createDecipheriv('aes-128-gcm', Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16)), Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12)));
  d.setAuthTag(cipher.subarray(cipher.length - 16));
  const plain = Buffer.concat([d.update(cipher.subarray(0, cipher.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, 'the record ends with its delimiter');
  return JSON.parse(plain.subarray(0, plain.length - 1).toString());
}

// The fake push service: answers each phone with its own status, keeps what it was sent.
function service(phones) {
  const got = [];
  const fetch = async (url, init) => {
    const p = phones.find(x => x.sub.endpoint === url);
    got.push({ url, headers: init.headers, body: Buffer.from(init.body), phone: p });
    if (p?.status === 'throw') throw new Error('network down');
    return { status: p?.status ?? 404 };
  };
  return { fetch, got, texts: () => got.map(g => open_(g.body, g.phone).text) };
}

const ask = (db, id, title = 'Which plan?') => {
  db.upsertTicket({ id, source: 't', title: `Wombat budget plan ${id}` });
  db.addEntry({ ticket: id, kind: 'question', key: `q:${id}`, round: 1, body: { text: `${title} Zelda Finch decides` } });
};

test('a new question sends one alert to each saved phone, and five at once send one alert', async () => {
  const db = open(), a = phone('a'), b = phone('b'), svc = service([a, b]);
  push.subscribe(db, a.sub); push.subscribe(db, b.sub);
  let t = 1_000_000;
  const alerts = push.createAlerts(db, { fetch: svc.fetch, now: () => t, settleMs: 5000 });
  await alerts.look(); // the first look learns what is open
  assert.equal(svc.got.length, 0);
  ask(db, 'T-1');
  await alerts.look(); t += 6000; await alerts.look();
  assert.equal(svc.got.length, 2, 'one alert for each of the two phones');
  assert.deepEqual(svc.texts(), ['1 question wait', '1 question wait']);
  t += 60_000; await alerts.look();
  assert.equal(svc.got.length, 2, 'the same question is told once');
  for (const i of [2, 3, 4, 5, 6]) ask(db, `T-${i}`);
  await alerts.look(); t += 3000; await alerts.look(); t += 3000; await alerts.look();
  assert.equal(svc.got.length, 4, 'five at once are one alert for each phone');
  assert.equal(svc.texts()[2], '6 questions wait', 'the count is of all the questions that wait');
});

test('an answered question sends no alert', async () => {
  const db = open(), a = phone('a'), svc = service([a]);
  push.subscribe(db, a.sub);
  let t = 1_000_000;
  const alerts = push.createAlerts(db, { fetch: svc.fetch, now: () => t, settleMs: 5000 });
  await alerts.look();
  ask(db, 'T-1');
  await alerts.look();
  db.addEntry({ ticket: 'T-1', kind: 'answer', key: 'a:T-1', round: 1, body: { text: 'yes' } });
  t += 6000; await alerts.look();
  assert.equal(svc.got.length, 0);
});

test('an alert holds no ticket title, question text or name: only the kind, the count and the page', async () => {
  const db = open(), a = phone('a'), svc = service([a]);
  push.subscribe(db, a.sub);
  let t = 1_000_000;
  const alerts = push.createAlerts(db, { fetch: svc.fetch, now: () => t, settleMs: 0 });
  await alerts.look();
  ask(db, 'T-1', 'Pay the Wombat invoice?');
  await alerts.look(); await alerts.look();
  await alerts.stopping();
  await push.send(db, push.alertOf('test'), { fetch: svc.fetch });
  assert.equal(svc.got.length, 3);
  for (const g of svc.got) {
    const sent = open_(g.body, g.phone);
    assert.deepEqual(Object.keys(sent).sort(), [...(sent.kind === 'questions' ? ['count'] : []), 'kind', 'text', 'url']);
    assert.equal(sent.url, '/');
    const everything = JSON.stringify([sent, g.url.replace(a.sub.endpoint, ''), g.headers['content-type']]);
    for (const secret of ['Wombat', 'Zelda', 'Finch', 'invoice', 'T-1']) assert.ok(!everything.includes(secret), `${secret} is not sent`);
  }
  assert.deepEqual(svc.texts(), ['1 question wait', 'The factory stopped', 'Test alert']);
});

test('the request is signed with the engine key and the private key stays in the database', async () => {
  const db = open(), a = phone('a'), svc = service([a]);
  push.subscribe(db, a.sub);
  await push.send(db, push.alertOf('test'), { fetch: svc.fetch, subject: 'https://engine.example.net' });
  const h = svc.got[0].headers, m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(h.authorization);
  assert.ok(m, 'a vapid header');
  const [, head, claims, sig, k] = m;
  assert.equal(k, push.keys(db).publicKey);
  const pub = Buffer.from(k, 'base64url');
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33)) }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
  const c = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(c.aud, new URL(a.sub.endpoint).origin);
  assert.equal(c.sub, 'https://engine.example.net');
  assert.equal(push.keys(db).publicKey, k, 'the keys are made once and kept');
});

test('a subscription the push service reports gone is removed, and a failed send is never thrown', async () => {
  const db = open(), live = phone('a'), gone = phone('b', 410), missing = phone('c', 404), broken = phone('d', 500), down = phone('e', 'throw');
  const all = [live, gone, missing, broken, down], svc = service(all);
  for (const p of all) push.subscribe(db, p.sub);
  const r = await push.send(db, push.alertOf('test'), { fetch: svc.fetch });
  assert.deepEqual(r, { sent: 1, gone: 2, failed: 2 });
  assert.deepEqual(push.subscriptions(db).map(s => s.endpoint).sort(), [live.sub.endpoint, broken.sub.endpoint, down.sub.endpoint].sort());
});

test('no work for a while is told once, and again only after work comes back', async () => {
  const db = open(), a = phone('a'), svc = service([a]);
  push.subscribe(db, a.sub);
  let t = 1_000_000, none = true;
  const alerts = push.createAlerts(db, { fetch: svc.fetch, now: () => t, idle: () => none, idleMs: 300_000 });
  await alerts.look(); t += 200_000; await alerts.look();
  assert.equal(svc.got.length, 0, 'not yet');
  t += 200_000; await alerts.look(); t += 60_000; await alerts.look();
  assert.deepEqual(svc.texts(), ['The factory has no work']);
  none = false; await alerts.look(); none = true; await alerts.look(); t += 400_000; await alerts.look();
  assert.equal(svc.got.length, 2, 'told again after work came and went');
});

test('the routes save, remove and test phones, and refuse a bad subscription', async () => {
  const db = open(), a = phone('a'), svc = service([a]);
  const srv = createApi(db, { token: 't', pushFetch: svc.fetch }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`, h = { authorization: 'Bearer t', 'content-type': 'application/json' };
  const call = (path, method, body, more = {}) => fetch(base + path, { method, headers: { ...h, ...more }, ...(body && { body: JSON.stringify(body) }) });
  try {
    const k = await (await call('/api/push', 'GET')).json();
    assert.equal(k.key, push.keys(db).publicKey);
    assert.ok(!JSON.stringify(k).includes('"d"'), 'no private key');
    assert.equal(k.subscriptions, 0);
    assert.equal((await call('/api/push/subscriptions', 'POST', a.sub)).status, 200);
    assert.equal((await call('/api/push/subscriptions', 'POST', a.sub)).status, 200);
    assert.equal((await (await call('/api/push', 'GET')).json()).subscriptions, 1, 'one phone saved once');
    for (const bad of [{}, { endpoint: 'http://push.example.com/x', keys: a.sub.keys }, { endpoint: 'https://127.0.0.1/x', keys: a.sub.keys }, { endpoint: 'https://localhost/x', keys: a.sub.keys },
      { endpoint: 'https://8.8.8.8/x', keys: a.sub.keys }, { endpoint: a.sub.endpoint, keys: { p256dh: 'AAAA', auth: a.sub.keys.auth } }, { endpoint: a.sub.endpoint, keys: { p256dh: a.sub.keys.p256dh, auth: 'AA' } }])
      assert.equal((await call('/api/push/subscriptions', 'POST', bad)).status, 400, JSON.stringify(bad).slice(0, 60));
    const test = await (await call('/api/push/test', 'POST')).json();
    assert.deepEqual(test, { sent: 1, gone: 0, failed: 0 });
    assert.equal(svc.texts()[0], 'Test alert');
    assert.deepEqual(await (await call('/api/push/subscriptions', 'DELETE', { endpoint: a.sub.endpoint })).json(), { removed: true, subscriptions: 0 });
    assert.deepEqual(await (await call('/api/push/test', 'POST')).json(), { sent: 0, gone: 0, failed: 0 });
  } finally { srv.close(); }
});

test('a request to subscribe from anyone the phone address does not allow is refused', async () => {
  const db = open(), a = phone('a'), svc = service([a]);
  const srv = createApi(db, { token: 't', pushFetch: svc.fetch, proxy: { logins: ['me@github'], origin: 'https://box.tailnet.example' } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`, h = { authorization: 'Bearer t', 'content-type': 'application/json' };
  const call = (path, method, body, login) => fetch(base + path, { method, headers: { ...h, ...(login && { 'tailscale-user-login': login }) }, ...(body && { body: JSON.stringify(body) }) });
  try {
    for (const login of ['someone@else', 'ME@GITHUB.evil', '']) {
      assert.equal((await call('/api/push/subscriptions', 'POST', a.sub, login || 'x')).status, 403, `login ${login}`);
      assert.equal((await call('/api/push/test', 'POST', null, login || 'x')).status, 403);
      assert.equal((await call('/api/push', 'GET', null, login || 'x')).status, 403);
      assert.equal((await call('/api/push/subscriptions', 'DELETE', { endpoint: a.sub.endpoint }, login || 'x')).status, 403);
    }
    const funnel = await fetch(`${base}/api/push/subscriptions`, { method: 'POST', headers: { ...h, 'tailscale-user-login': 'me@github', 'tailscale-funnel-request': '?1' }, body: JSON.stringify(a.sub) });
    assert.equal(funnel.status, 403, 'a public request is refused even with an allowed login');
    assert.equal(push.subscriptions(db).length, 0, 'nothing was saved');
    assert.equal((await call('/api/push/subscriptions', 'POST', a.sub, 'Me@GitHub')).status, 200, 'an allowed login is let through');
    assert.equal(push.subscriptions(db).length, 1);
  } finally { srv.close(); }
});
