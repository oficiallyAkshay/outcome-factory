// A board's build runbook can be a read-only copy (an index folder linked to a pinned checkout), so a release's new owner
// rules never reached it and a build restarted many times without saving its progress. Every build now reads the shipped
// owner rules ("## ... (owner, YYYY-MM-DD)") in its prompt, whatever the board's copy holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { ownerSections, carryOwnerRules } from '../src/instructions.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHIPPED = readFileSync(join(root, 'template', 'index', 'build.md'), 'utf8');
const RESTART = '## A restart loses nothing (owner, 2026-12-19)';
const OFFSCREEN = "## Nothing appears on the owner's screen (owner, 2026-12-19)";
const reply = '{"type":"result","subtype":"success","is_error":false,"result":"RESULT: {\\"status\\":\\"done\\",\\"result\\":\\"ok\\"}"}\n';
// A board copy of its own shape: its own steps and its own dated section, none of the shipped owner rules.
const BOARD = '# Build (the board\'s runbook)\n\n- Follow the pack runbook.\n\n## Browsers run in the background (owner, 2026-12-17)\n\nRun headless.\n';

test('the shipped build runbook holds the restart and offscreen owner rules', () => {
  const heads = ownerSections(SHIPPED).map(s => s.heading);
  assert.ok(heads.includes(RESTART) && heads.includes(OFFSCREEN), heads.join('\n'));
  assert.match(SHIPPED, /\.proof\/progress\.md/);
});

test('a board copy without the owner rules gets each shipped one whole, and keeps all of its own lines', () => {
  const out = carryOwnerRules(BOARD, SHIPPED);
  for (const s of ownerSections(SHIPPED)) assert.ok(out.includes(s.text), `lacks ${s.heading}`);
  for (const l of BOARD.split('\n').filter(Boolean)) assert.ok(out.includes(l), `lost ${l}`);
  assert.equal(carryOwnerRules(out, SHIPPED), out, 'a second pass changes nothing');
});

test('a board copy with a stale owner rule of the same heading reads the shipped text in its place', () => {
  const stale = `${BOARD}\n${RESTART}\n\nCommit at the end.\n\n## After\n\nLast line.\n`;
  const out = carryOwnerRules(stale, SHIPPED), shipped = ownerSections(SHIPPED).find(s => s.heading === RESTART).text;
  assert.ok(out.includes(shipped));
  assert.doesNotMatch(out, /Commit at the end\./);
  assert.equal(out.split(RESTART).length, 2, 'the heading appears once');
  assert.match(out, /## After\n\nLast line\./);
});

test('a build started from a read-only board copy reads both owner rules in its prompt', async () => {
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  mkdirSync(join(home, 'index'));
  writeFileSync(join(home, 'index', 'build.md'), BOARD);
  chmodSync(join(home, 'index', 'build.md'), 0o444);
  chmodSync(join(home, 'index'), 0o555);
  let prompt;
  const run = async (cmd, args, opts) => { prompt = opts.input; return reply; };
  try {
    await cliAgent({ run, home }).run({ index: 'index/build.md', ticket: { id: 'T-1', title: 't' }, outputs: {} });
  } finally { chmodSync(join(home, 'index'), 0o755); }
  for (const s of ownerSections(SHIPPED)) assert.ok(prompt.includes(s.text), `the prompt lacks ${s.heading}`);
  assert.match(prompt, /Follow the pack runbook\./);
  assert.equal(readFileSync(join(home, 'index', 'build.md'), 'utf8'), BOARD, 'the board copy is never written');
});

test('an index file outside a board index folder is read as it is', async () => {
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  writeFileSync(join(home, 'build.md'), 'Build the change.');
  let prompt;
  const run = async (cmd, args, opts) => { prompt = opts.input; return reply; };
  await cliAgent({ run, home }).run({ index: 'build.md', ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.doesNotMatch(prompt, /A restart loses nothing/);
});
