import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncInstructions, mergeLines, flagText } from '../src/instructions.mjs';

// A board folder with its own copies under index/, and a shipped folder standing in for template/index.
function setup({ copy, shipped, name = 'review.md' }) {
  const dir = mkdtempSync(join(tmpdir(), 'of-instr-')), base = join(dir, 'board'), ship = join(dir, 'shipped');
  mkdirSync(join(base, 'index'), { recursive: true }); mkdirSync(ship);
  if (copy != null) writeFileSync(join(base, 'index', name), copy);
  writeFileSync(join(ship, name), shipped);
  const state = join(base, 'state', 'instructions.json');
  const release = text => writeFileSync(join(ship, name), text);
  const read = () => readFileSync(join(base, 'index', name), 'utf8');
  const write = text => writeFileSync(join(base, 'index', name), text);
  return { base, ship, state, release, read, write, run: () => syncInstructions({ base, state, shipped: ship }) };
}

const V1 = '# Review\n\n- File picks under the outcome.\n- One line each.\n';
const V2 = '# Review\n\n- File picks under the outcome.\n- Put them in blocking order.\n- One line each.\n- Done-when lines stay short.\n';

test('a copy never edited gets the new shipped lines, each after the line it follows in the shipped file', () => {
  const s = setup({ copy: V1, shipped: V1 });
  assert.deepEqual(s.run(), { added: [], flagged: [], replaced: [], unwritable: [] });
  s.release(V2);
  const r = s.run();
  assert.equal(s.read(), V2);
  assert.deepEqual(r.added, [{ file: 'index/review.md', lines: ['- Put them in blocking order.', '- Done-when lines stay short.'] }]);
  assert.deepEqual(r.flagged, []);
  assert.deepEqual(s.run(), { added: [], flagged: [], replaced: [], unwritable: [] }, 'a second start changes nothing');
});

test('a board made before the record existed: a copy with only shipped lines counts as never edited', () => {
  const s = setup({ copy: V1, shipped: V2 });
  const r = s.run();
  assert.equal(s.read(), V2);
  assert.equal(r.added[0].lines.length, 2);
});

test('an edited copy keeps its own line untouched and is flagged with the new shipped lines, never written', () => {
  const s = setup({ copy: V1, shipped: V1 });
  s.run();
  const mine = '# Review\n\n- File picks under the outcome.\n- My own rule for this board.\n- One line each.\n';
  s.write(mine);
  s.release(V2);
  const r = s.run();
  assert.equal(s.read(), mine, 'the edited copy is not written');
  assert.equal(readFileSync(join(s.ship, 'review.md'), 'utf8'), V2, 'the shipped file is never written');
  assert.deepEqual(r.added, []);
  assert.deepEqual(r.flagged, [{ file: 'index/review.md', lines: ['- Put them in blocking order.', '- Done-when lines stay short.'] }]);
  assert.deepEqual(s.run().flagged, r.flagged, 'the flag stays across starts');
  s.write(`${mine}- Put them in blocking order.\n- Done-when lines stay short.\n`);
  assert.deepEqual(s.run().flagged, [], 'a flagged line the owner copied in leaves the flag');
});

test('an edited board met for the first time is recorded, not flagged: lines it left out on purpose are not new', () => {
  const s = setup({ copy: '# Mine\n- Only my lines.\n', shipped: V1 });
  assert.deepEqual(s.run(), { added: [], flagged: [], replaced: [], unwritable: [] });
  s.release(V2);
  assert.deepEqual(s.run().flagged, [{ file: 'index/review.md', lines: ['- Put them in blocking order.', '- Done-when lines stay short.'] }]);
});

test('a line only in the copy stays when an unedited copy takes new lines; a shipped file with no board copy is skipped', () => {
  const s = setup({ copy: V1, shipped: V1 });
  s.run();
  s.release('# Review\n\n- One line each.\n- A new rule.\n'); // the release drops a line the copy still has
  s.run();
  assert.equal(s.read(), '# Review\n\n- File picks under the outcome.\n- One line each.\n- A new rule.\n');
  const none = setup({ copy: null, shipped: V1 });
  assert.deepEqual(none.run(), { added: [], flagged: [], replaced: [], unwritable: [] });
  assert.equal(existsSync(join(none.base, 'index', 'review.md')), false);
});

test('mergeLines puts a line with no earlier shipped neighbour at the top and keeps the last newline', () => {
  assert.equal(mergeLines('b\n', 'a\nb\n', ['a']), 'a\nb\n');
  assert.equal(mergeLines('a\n', 'a\nb\n', ['b']), 'a\nb\n');
});

test('a retired verdict line is rewritten to the current shipped form, also in an edited copy, and the record keeps the change', () => {
  const old = '   RESULT: {"status":"done","verdict":"met"|"more","lines":[{"line":1,"met":true|false,"value":"<what you measured>"}]}';
  const now = '   RESULT: {"status":"done","verdict":"met"|"more","lines":[{"line":1,"result":"met"|"wait"|"not met","value":"<what you measured>"}]}';
  const ship = `# Review\n\n- My verdict:\n${now}\n- One line each.\n`;
  const s = setup({ copy: ship, shipped: ship });
  s.run();
  const mine = `# Review\n\n- My own rule for this board.\n- My verdict:\n${old}\n- One line each.\n`;
  s.write(mine);
  const r = s.run();
  assert.equal(s.read(), mine.replace(old, now), 'only the retired line changes; the owner\'s own line stays');
  assert.deepEqual(r.replaced, [{ file: 'index/review.md', lines: [{ from: old, to: now }] }]);
  assert.deepEqual(r.flagged, [], 'the current form is not flagged as a missing line');
  assert.deepEqual(JSON.parse(readFileSync(s.state, 'utf8'))['review.md'].replaced, [{ from: old, to: now }]);
  assert.deepEqual(s.run().replaced, [], 'a second start changes nothing');
  assert.equal(s.read(), mine.replace(old, now));
});

test('a copy in a read-only index folder that lacks a current or new shipped line is listed for one alarm, never thrown', () => {
  const old = '- Reach >= 15 merged PRs; 30 days.';
  const now = '- `proofRow`: a line with no `proof` is checked by hand.';
  const ship = `# Review\n\n- One line each.\n${now}\n- A new rule.\n`;
  const first = `# Review\n\n- One line each.\n${old}\n`;
  const s = setup({ copy: first, shipped: first });
  s.run(); // the board took the old release as shipped, so its copy is never edited
  s.release(ship);
  const before = s.read(), dir = join(s.base, 'index');
  chmodSync(join(dir, 'review.md'), 0o444); chmodSync(dir, 0o555);
  try {
    const r = s.run();
    assert.equal(s.read(), before, 'the copy is left as it is');
    assert.deepEqual(r.replaced, []);
    assert.deepEqual(r.added, []);
    assert.deepEqual(r.unwritable, [{ file: 'index/review.md', lines: [now, '- A new rule.'] }]);
    const text = flagText(r.flagged, r.unwritable);
    assert.equal(text.split('\n').length, 1, 'one line for the one file');
    assert.match(text, /index\/review\.md cannot be written \(its index folder is read-only\)/);
    assert.ok(text.includes(JSON.stringify(now)) && text.includes('"- A new rule."'));
    assert.deepEqual(s.run().unwritable, r.unwritable, 'the alarm stays while the folder is read-only');
  } finally { chmodSync(dir, 0o755); chmodSync(join(dir, 'review.md'), 0o644); }
  const r = s.run();
  assert.deepEqual(r.unwritable, [], 'a writable folder clears it');
  assert.equal(s.read(), ship);
});
