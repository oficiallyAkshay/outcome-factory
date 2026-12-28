// The What's new note rules (a feature note, a drawn .svg, steps) go only to the repository whose gate checks them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { CONTRACT, contractFor, NOTE_RULES } from '../adapters/agent/result.mjs';

const NOTE = /illustrations\.md|\.github\/notes\/|"noNote"|"steps"/;
const ticket = { id: 'T-1', title: 'x', body: 'y' };
const done = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: {"status":"done","result":"ok"}', usage: {}, total_cost_usd: 0 });

async function promptFor(options) {
  let input;
  const run = async (cmd, args, opts) => { input = opts.input; return done; };
  await cliAgent({ run }, options).run({ step: { id: 'build' }, ticket, outputs: {} });
  return input;
}

test('the contract keeps the kind of the change for every repository and the note rules only when asked', () => {
  assert.match(contractFor(false), /"prKind"/);
  assert.doesNotMatch(contractFor(false), NOTE);
  assert.match(contractFor(true), NOTE);
  assert.equal(CONTRACT, contractFor(true));
  assert.ok(NOTE_RULES.length > 500);
});

test('a build prompt for another repository holds no note rule and this repository prompt still does', async () => {
  assert.doesNotMatch(await promptFor({ releaseNotes: false }), NOTE);
  assert.match(await promptFor({ releaseNotes: true }), NOTE);
  assert.match(await promptFor({}), NOTE, 'the setting defaults to the old contract');
});
