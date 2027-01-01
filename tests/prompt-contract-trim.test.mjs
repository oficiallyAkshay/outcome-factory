// The What's new note rules (a feature note, a drawn .svg, steps) go only to the repository whose gate checks them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliAgent, shipsheetOf } from '../adapters/agent/cli.mjs';
import { CONTRACT, contractFor, NOTE_RULES } from '../adapters/agent/result.mjs';

const NOTE = /illustrations\.md|\.github\/notes\/|"noNote"|"steps"/;
const ticket = { id: 'T-1', title: 'x', body: 'y' };
const done = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: {"status":"done","result":"ok"}', usage: {}, total_cost_usd: 0 });

async function promptFor(options, cfg = {}) {
  let input;
  const run = async (cmd, args, opts) => { input = opts.input; return done; };
  await cliAgent({ run, ...cfg }, options).run({ step: { id: 'build' }, ticket, outputs: {} });
  return input;
}

test('the contract keeps the kind of the change for every repository and the change rules only when asked', () => {
  assert.match(contractFor(false), /"prKind"/);
  assert.doesNotMatch(contractFor(false), NOTE);
  assert.match(contractFor(true), NOTE);
  assert.equal(CONTRACT, contractFor(true));
  assert.ok(NOTE_RULES.length > 500);
  assert.match(NOTE_RULES, /\.shipsheet\/changes\//);
});

test('a build prompt holds the change rules in a product with a Shipsheet settings file and none in one without', async () => {
  const withIt = mkdtempSync(join(tmpdir(), 'ship-')), without = mkdtempSync(join(tmpdir(), 'ship-'));
  mkdirSync(join(withIt, '.shipsheet'));
  writeFileSync(join(withIt, '.shipsheet', 'settings.json'), '{"writing":"default"}');
  assert.equal(shipsheetOf(withIt), true);
  assert.equal(shipsheetOf(without), false);
  assert.match(await promptFor({}, { repo: withIt }), NOTE);
  assert.doesNotMatch(await promptFor({}, { repo: without }), NOTE);
});
