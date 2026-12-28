import { test } from 'node:test';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { open, INTAKE_FAMILIES, checkFamilies, ownerOfKey } from '../src/db.mjs';
import { FIXES } from '../src/fixes.mjs';
import { hold, settle, release } from '../src/limiter.mjs';

test('every declared family has an owner and a shape, and no two overlap', () => {
  assert.ok(INTAKE_FAMILIES.length >= 100);
  for (const f of INTAKE_FAMILIES) {
    assert.match(f.owner, /^(src|adapters|bin)\/.+\.mjs$/, f.prefix);
    assert.ok(['json', 'text', 'ms', 'flag', 'hash'].includes(f.shape), f.prefix);
  }
  assert.deepEqual(checkFamilies(), []);
});

test('the check names two families that cover one name', () => {
  const mk = prefix => ({ prefix, owner: 'src/x.mjs', shape: 'text' });
  assert.equal(checkFamilies([mk('a:'), mk('a:b:')]).length, 1);
  assert.equal(checkFamilies([mk('solo'), mk('solo')]).length, 1);
  assert.equal(checkFamilies([mk('solo'), mk('solo2')]).length, 0);
});

test('a name is owned by one family', () => {
  assert.equal(ownerOfKey('place:run-1').owner, 'adapters/agent/remote.mjs');
  assert.equal(ownerOfKey('cell:goes:run-1').prefix, 'cell:goes:');
  assert.equal(ownerOfKey('nothing:here'), null);
});

test('a strict database refuses a write under an undeclared name; a plain one keeps its old freedom', () => {
  const strict = open(':memory:', { families: true });
  strict.kv('push:told', '[]');
  assert.equal(strict.kv('push:told'), '[]');
  assert.throws(() => strict.kv('made-up:one', '1'), /no declared family/);
  assert.equal(strict.kv('made-up:one'), null);
  const plain = open(':memory:');
  plain.kv('made-up:one', '1');
  assert.equal(plain.kv('made-up:one'), '1');
});

test('the limiter writes its state on a strict database: a turn, its settling and its release throw nothing', () => {
  const strict = open(':memory:', { families: true });
  assert.equal(ownerOfKey('limiter:github').owner, 'src/limiter.mjs');
  assert.equal(hold(strict, 'github', 'pr.new', 'run-1'), null);
  settle(strict, 'github', 'pr.new', 'run-1', 'pass');
  assert.doesNotThrow(() => release(strict, 'github', 'run-1'));
  assert.ok(JSON.parse(strict.kv('limiter:github')));
});

// The serve process writes on a strict database; a name it forgot to declare answered 500 after an update was installed (2026-12-27).
test('every name bin/of.mjs keeps in the intake table is declared', () => {
  const src = readFileSync(new URL('../bin/of.mjs', import.meta.url), 'utf8');
  const names = [...src.matchAll(/\bkv\('([^']+)'/g)].map(m => m[1]);
  assert.ok(names.includes('update:last'));
  for (const name of names) assert.ok(ownerOfKey(name), name);
  const strict = open(':memory:', { families: true });
  strict.kv('update:last', '1');
  assert.equal(strict.kv('update:last'), '1');
});

test("the alarm fix writer owns the names it keeps its open tickets under", () => {
  assert.equal(ownerOfKey("alarm:engine:job-refused")?.owner, "src/fixes.mjs");
  assert.deepEqual(checkFamilies(), []);
});

// Each value is one a live board held when its family said another shape: those writes were refused, and every proof check failed (2026-12-28).
test('the values the engine writes fit the declared shapes', () => {
  const strict = open(':memory:', { families: true });
  const live = { 'prooflook:method:T-1:key': 'command: gh pr list', 'proofunread:open:T-1:cell:cause': 'T-2', 'proofwhy:open:T-1:key': 'T-2', 'linear:hash:T-1': 'ab12cd34ef',
    'burst:slot:T-1#build-1': 'cell-1', 'burst:lost:T-1#build-1': 'cell-1', 'burst:at': 'soon', 'oldwait:ask:T-1#build-1': 'kept', 'landlook:T-1': 'over', 'report:seen:T-1': 'r-1',
    'moot:read:T-1#build-1': '{"at":1}', 'moot:T-1': '12', 'page-cursor': 'c-1', 'left:T-1#build-1': 'a commit', 'lastmsg:T-1#build-1': 'Done.',
    'filelist:T-1': '[]', 'upload:x': '1', 'look-route:T-1': '{"look":false}', 'question-state:T-1': '1 00af', 'proofsched:heldon:T-1': 'load', 'stops:selftest': '{"at":1}',
    'linear-id:x': 'T-1', 'stopped:T-1#build-1': '{}', 'refused-push:T-1': '038966de', 'packtry:T-1#build-1': '1', 'chatboot:m': 'b', 'livefollow:T-1': '{}' };
  for (const [name, value] of Object.entries(live)) assert.doesNotThrow(() => strict.kv(name, value), name);
});

test('a database file keeps a write that does not fit the list and logs it once for each family', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-intake-')), said = [];
  try {
    for (const mode of [{ families: true }, { job: true }]) {
      const db = open(join(dir, 'work.db'), { ...mode, log: m => said.push(m) });
      said.length = 0;
      db.kv('push:one', 'not json'); db.kv('push:two', 'not json'); db.kv('made-up:one', '1'); db.kv('made-up:two', '1');
      assert.equal(db.kv('push:two'), 'not json');
      assert.equal(db.kv('made-up:two'), '1');
      assert.deepEqual(said.map(m => m.split(' ')[2]), ['push:one', 'made-up:one']);
      db.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('every name the fix index keeps its open tickets under is declared, and a strict database takes each', () => {
  const facts = { cause: 'fault-record', ticket: 'T-1', sid: 'build', outcome: 'O-1', l: { line: 1 }, machine: 'm', gap: 'g', board: false, run: 'r' };
  const strict = open(':memory:', { families: true });
  for (const [kind, e] of Object.entries(FIXES)) {
    for (const cause of e.causes(facts)) {
      assert.ok(ownerOfKey(cause), `${kind}: ${cause}`);
      assert.doesNotThrow(() => strict.kv(cause, 'T-9'));
    }
  }
  assert.ok(ownerOfKey('alarm:fault-record'));
});
