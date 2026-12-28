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
  const f = figures({ usage: { tickets_open: 0 } });
  assert.equal(f.tickets_open, 0);
  assert.equal(f.tickets_done, null);
  assert.equal(figures(null).installs, null);
  assert.deepEqual(Object.values(show(figures(null))).filter((v) => v !== null), []);
});

test('the failed share needs both counts and never says 0% for some failures', () => {
  assert.equal(figures({ usage: { runs_failed: 3 } }).fail_rate, null);
  assert.equal(percent(figures({ usage: { runs_total: 100, runs_failed: 4 } }).fail_rate), '4%');
  assert.equal(percent(0.001), '<1%');
  assert.equal(percent(null), null);
});

test('the page holds no sample figure, no look switch and says the numbers are shared', () => {
  const html = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
  const block = html.slice(html.indexOf('<h2', html.indexOf('id="numbers"')), html.indexOf('id="download"'));
  assert.ok(!/data-look|mock:change|data-state="sample"/.test(html));
  assert.ok(!/\d/.test(block.replace(/<[^>]*>/g, '').replace('1 square = 100', '').replace(/&#\d+;/g, '')), 'no digit in the text of the block');
  assert.ok(block.includes('chose to share'));
  assert.ok(block.includes(NOT_YET));
  for (const f of ['numbers.js', 'numbers.css']) assert.ok(!/mock:change|data-look/.test(readFileSync(new URL('../site/numbers/' + f, import.meta.url), 'utf8')));
});
