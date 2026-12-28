import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { open } from '../src/db.mjs';
import * as push from '../src/push.mjs';

const b64 = buf => Buffer.from(buf).toString('base64url');
function phone() {
  const e = createECDH('prime256v1'); e.generateKeys();
  return { endpoint: `https://push.a.example.com/send/${b64(randomBytes(12))}`, keys: { p256dh: b64(e.getPublicKey()), auth: b64(randomBytes(16)) } };
}

test('a failed first send is retried on the next pass and not sent twice after success', async () => {
  const db = open(), p = phone();
  push.subscribe(db, p);
  let status = 500, calls = 0;
  const fetch = async () => { calls++; return { status }; };
  const logs = [];
  let t = 1_000_000;
  const alerts = push.createAlerts(db, { fetch, now: () => t, settleMs: 0, log: m => logs.push(m) });
  await alerts.look();
  db.upsertTicket({ id: 'T-1', source: 't', title: 'x' });
  db.addEntry({ ticket: 'T-1', kind: 'question', key: 'q:T-1', round: 1, body: { text: 'Which?' } });
  await alerts.look(); t += 1000; await alerts.look();
  assert.equal(calls, 1, 'first send failed');
  assert.ok(logs.some(m => m.includes('alert not sent')), 'the failure is logged');
  status = 201; t += 1000; await alerts.look();
  assert.equal(calls, 2, 'retried on the next pass');
  t += 1000; await alerts.look(); t += 1000; await alerts.look();
  assert.equal(calls, 2, 'not sent again after success');
});
