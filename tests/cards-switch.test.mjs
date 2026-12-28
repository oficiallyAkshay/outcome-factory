// cards.reviews ships off: with it off every question keeps its plain form; a card that cannot draw or a failed engine call
// leaves a question that can be answered; turning it off in the middle of a run loses nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settings, saveSettings } from '../src/config.mjs';
import { cardsOn, withCard, plainForm } from '../src/cards.mjs';
import { assertValid } from '../src/schema.mjs';

const file = () => { const f = join(mkdtempSync(join(tmpdir(), 'cards-')), 'config.json'); writeFileSync(f, '{}\n'); return f; };
const KINDS = [{ text: 'Which page?', choices: [{ label: 'A' }] }, { text: 'Merge this?', choices: [{ label: 'Yes' }] }, { text: 'Name the file?', body: 'Two lines' }];

test('the switch ships off, and the settings carry it', () => {
  const f = file();
  assert.equal(settings(f).cards.reviews, false);
  assert.equal(cardsOn(f), false);
  assert.doesNotThrow(() => assertValid('config', { cards: { reviews: true } }));
  assert.throws(() => assertValid('config', { cards: { reviews: 'yes' } }));
});

test('off: a question of each kind is kept as it was, and draw is never called', () => {
  const f = file();
  for (const q of KINDS) {
    const kept = withCard(f, q, () => { throw new Error('drawn'); });
    assert.deepEqual(kept, q);
  }
});

test('on: a card that cannot draw and a failed engine call both leave the plain question, with one fault each', () => {
  const f = file();
  saveSettings(f, { cards: { reviews: true } });
  assert.equal(cardsOn(f), true);
  const faults = [];
  const a = withCard(f, KINDS[0], () => { throw new Error('no room to draw'); }, c => faults.push(c));
  const b = withCard(f, KINDS[1], () => { throw new Error('engine call failed: 503'); }, c => faults.push(c));
  assert.deepEqual([a, b], [KINDS[0], KINDS[1]]);
  assert.deepEqual(faults, ['no room to draw', 'engine call failed: 503']);
  assert.deepEqual(withCard(f, KINDS[2], () => 'card').card, 'card');
});

test('turned off in the middle of a run: the question is answered in the plain form', () => {
  const f = file();
  saveSettings(f, { cards: { reviews: true } });
  const q = withCard(f, KINDS[0], () => ({ title: 'page' }));
  assert.ok(q.card);
  assert.equal(plainForm(f, q), q, 'still on: the card stays');
  saveSettings(f, { cards: { reviews: false } });
  assert.equal(cardsOn(f), false, 'read live, with no restart');
  assert.deepEqual(plainForm(f, q), KINDS[0]);
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).cards.reviews, false);
});
