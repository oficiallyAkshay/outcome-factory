import { test } from 'node:test';
import assert from 'node:assert/strict';
import { removeDir } from './remove-dir.mjs';

test('a folder that a late writer refills (ENOTEMPTY) is removed on a later try, and the clean-up does not throw', () => {
  let calls = 0;
  const rm = () => { if (++calls < 3) throw Object.assign(new Error('directory not empty'), { code: 'ENOTEMPTY' }); };
  assert.equal(removeDir('/tmp/x', rm), true);
  assert.equal(calls, 3);
});

test('a folder that is never empty is given up without a throw; another fault still throws', () => {
  assert.equal(removeDir('/tmp/x', () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }), false);
  assert.throws(() => removeDir('/tmp/x', () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); }), /no/);
});
