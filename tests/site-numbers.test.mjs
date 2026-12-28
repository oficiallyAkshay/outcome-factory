import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { short, figures, percent, show, NOT_YET } from '../site/numbers/numbers.js';

test('counts take the short forms k and m', () => {
  assert.equal(short(860), '860');
  assert.equal(short(1000), '1k');
  assert.equal(short(41700), '41.7k');
  assert.equal(short(123456), '123k');
  assert.equal(short(999999), '1m');
  assert.equal(short(3200000), '3.2m');
});

test('a number that is not read is null, never 0', () => {
  assert.equal(short(undefined), null);
  assert.equal(short(-1), null);
  assert.equal(short('12'), null);
  const f = figures({ status: 'ok', usage: { tickets_open: 0 } });
  assert.equal(f.tickets_open, 0);
  assert.equal(f.tickets_done, null);
  assert.equal(figures(null).installs, null);
  assert.deepEqual(Object.values(show(figures(null))).filter((v) => v !== null), []);
});

test('the failed share needs both counts and never says 0% for some failures', () => {
  assert.equal(figures({ status: 'ok', usage: { runs_failed: 3 } }).fail_rate, null);
  assert.equal(percent(figures({ status: 'ok', usage: { runs_total: 100, runs_failed: 4 } }).fail_rate), '4%');
  assert.equal(percent(0.001), '<1%');
  assert.equal(percent(null), null);
});

test('the page holds no sample figure, no look switch and says the numbers are shared', () => {
  const html = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
  const block = html.slice(html.indexOf('<h2', html.indexOf('id="numbers"')), html.indexOf('id="download"'));
  assert.ok(!/data-look|mock:change|data-state="sample"/.test(html));
  assert.ok(!/\d/.test(block.split('<').map(s => s.slice(s.indexOf('>') + 1)).join(' ').replace('1 square = 100', '').replace(/&#\d+;/g, '')), 'no digit in the text of the block');
  assert.ok(block.includes('chose to share'));
  assert.ok(block.includes(NOT_YET));
  for (const f of ['numbers.js', 'numbers.css']) assert.ok(!/mock:change|data-look/.test(readFileSync(new URL('../site/numbers/' + f, import.meta.url), 'utf8')));
});

test('a file in the documented shape gives each number on the page', () => {
  const file = {
    version: '1.0', product: 'outcome-factory', status: 'ok', window_days: 30, installs_sending: 42, active_installs: 27,
    usage: { daily_reports: 1980, tickets_open: 214, outcomes_open: 38, pull_requests: 5310, runs_total: 48200, runs_failed: 3856 },
    adoption: { installs_reporting: 42, unique_users: 61 }, impact: { tickets_done: 8640, outcomes_done: 412 },
  };
  assert.deepEqual(show(figures(file)), { tickets_done: '8.6k', tickets_open: '214', outcomes_open: '38', outcomes_done: '412', pull_requests: '5.3k', installs: '42', users: '61', fail_rate: '8%' });
});

test('a "no data yet" file leaves every number unread', () => {
  assert.deepEqual(Object.values(show(figures({ version: '1.0', product: 'outcome-factory', status: 'no data yet' }))).filter((v) => v !== null), []);
});
