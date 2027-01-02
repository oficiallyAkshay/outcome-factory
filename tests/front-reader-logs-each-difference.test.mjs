// A bad reading logs each difference by route, ticket and field; a good reading ends the alarm of a bad one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepReading } from '../src/front-watch.mjs';

test('each difference is a log line and a good reading clears the alarm', () => {
  const lines = [], alarms = [], cleared = [], guard = { reading() {}, active: () => true };
  const list = [{ route: '/api/tickets', ticket: 'T-1', field: 'title', held: '"a"', full: '"b"' }, { route: '/api/tickets', ticket: 'T-2', field: '(row)', held: null, full: 'a row' }];
  assert.equal(keepReading({ guard, alarm: a => alarms.push(a), clear: k => cleared.push(k), log: m => lines.push(m) }, { ok: false, differences: 2, detail: 'two', list }), true);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /T-1 title held "a" full "b"/);
  assert.equal(alarms.length, 1); assert.deepEqual(cleared, []);
  assert.equal(keepReading({ guard, alarm: a => alarms.push(a), clear: k => cleared.push(k), log: m => lines.push(m) }, { ok: true, differences: 0, detail: 'none' }), false);
  assert.deepEqual(cleared, ['trial:reader']);
});
