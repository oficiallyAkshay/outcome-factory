// A refused timed call raises one alarm naming the call and the answer, and keeps it until a good answer for that call and target.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { http } from '../adapters/outbound.mjs';
import { retriesCount } from '../src/outbound-check.mjs';

const reply = status => async () => ({ status, headers: new Headers() });
const ask = (db, call, target, status) => http({ db, call, target, named: true, fetch: reply(status) }, 'https://x.invalid/');
const key = (call, target) => `engine:refused:${call}:${target}`;

test('a required-checks 403 with no earlier alarm raises one alarm naming the call and the answer', async () => {
  const db = open(':memory:');
  await ask(db, 'required-checks', 'o/a', 403);
  const a = db.alarms().find(x => x.key === key('required-checks', 'o/a'));
  assert.ok(a && a.count === 1);
  assert.match(a.text, /required-checks of o\/a was refused.*403/);
  assert.equal(retriesCount(db, { paused: false }) - 1, 0, 'no bare refusal is counted (the 1 is the missing planted check)');
  await ask(db, 'required-checks', 'o/a', 403);
  assert.equal(db.alarmed(key('required-checks', 'o/a')).count, 1, 'one alarm, not one for each refusal');
});

test('every call kind raises one; a rate limit, a 401 and a 500 raise none', async () => {
  const db = open(':memory:');
  for (const k of ['runner-watch', 'github-poll', 'strays', 'screen-status']) await ask(db, k, 'o/a', 404);
  for (const k of ['runner-watch', 'github-poll', 'strays', 'screen-status']) assert.equal(db.alarmed(key(k, 'o/a')).count, 1, k);
  await ask(db, 'other', 'o/a', 401); await ask(db, 'other', 'o/a', 429); await ask(db, 'other', 'o/a', 500);
  assert.equal(db.alarms().filter(x => x.key.includes(':other:')).length, 0);
});

test('a recovery attempt with no good answer in between leaves the alarm standing; a good answer clears it', async () => {
  const db = open(':memory:'), k = key('runner-watch', 'o/a');
  await ask(db, 'runner-watch', 'o/a', 403);
  assert.equal(db.clearAlarm(k), false);
  assert.equal(db.alarmed(k).count, 1);
  await ask(db, 'runner-watch', 'o/a', 200);
  assert.equal(db.clearAlarm(k), true);
  assert.equal(db.alarmed(k).count, 0);
  await ask(db, 'runner-watch', 'o/a', 403);
  assert.equal(db.alarmed(k).count, 1, 'a new refusal raises again');
});
