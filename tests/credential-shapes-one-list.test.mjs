// The engine's screen and both cell files read one list of credential shapes, so each refuses the same tokens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { KEY_SHAPES } from '../src/screen.mjs';
import { redact } from '../cell/receiver/index.mjs';
import { checkSettings } from '../cell/mac.mjs';

const tail = 'a1B2c3D4e5F6g7H8i9J0k1L2';
// Built from pieces so no line here has the shape of a credential.
const samples = { ops: ['ops', '_', tail].join(''), stripe: ['sk', '_live_', tail].join(''), bearer: ['Bearer', ' ', tail].join(''), aws: ['AKIA', 'ABCDEFGHIJKLMNOP'].join('') };

test('the engine screen refuses an ops token, a Stripe key and a Bearer token', () => {
  for (const [name, s] of Object.entries(samples)) assert.ok(KEY_SHAPES.some(p => p.test(s)), name);
});

test('the receiver redacts them', () => {
  for (const [name, s] of Object.entries(samples)) assert.equal(redact(`x ${s} y`), 'x [redacted] y', name);
});

test('the Mac settings check refuses them', () => {
  for (const [name, s] of Object.entries(samples)) assert.throws(() => checkSettings({ repos: {}, keys: [s] }), /looks like a secret/, name);
});

test('only one file spells the GitHub token shape', () => {
  const lit = ['gh', '[pousr]_'].join('');
  for (const f of ['src/screen.mjs', 'cell/receiver/index.mjs', 'cell/mac.mjs']) assert.ok(!readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').includes(lit), f);
  assert.ok(readFileSync(new URL('../src/credential-shapes.mjs', import.meta.url), 'utf8').includes(lit));
});
