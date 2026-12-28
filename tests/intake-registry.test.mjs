import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { open, INTAKE_FAMILIES, checkFamilies, ownerOfKey } from '../src/db.mjs';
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

test('a proof line keeps its method as text and its last look as JSON on a strict database', () => {
  const strict = open(':memory:', { families: true });
  assert.doesNotThrow(() => strict.kv('prooflook:method:OSS-1:a-line', 'sqlite3 -readonly x.db "select 1"'));
  assert.doesNotThrow(() => strict.kv('prooflook:last:OSS-1:a-line', '{"at":1}'));
  assert.throws(() => strict.kv('prooflook:last:OSS-1:a-line', 'not json'), /must be shape json/);
});
