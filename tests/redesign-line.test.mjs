// Which tickets ask for a new layout of screens that exist (src/roles.mjs redesigns).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redesigns } from '../src/roles.mjs';

test('the line decides, then the title; quoted text and the body do not', () => {
  assert.equal(redesigns({ title: 'Design the phone screens', body: 'Goal.\nRedesign: yes\n' }), true);
  assert.equal(redesigns({ title: 'Redesign the phone screens', body: '' }), true);
  assert.equal(redesigns({ title: 'Redesign the phone screens', body: 'Redesign: no' }), false);
  assert.equal(redesigns({ title: 'Fix the header', body: 'It came from the redesign of last week.\n> Redesign: yes' }), false);
  assert.equal(redesigns(null), false);
});
