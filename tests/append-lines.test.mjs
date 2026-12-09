import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendLines } from '../src/outcome-file.mjs';

test('a line added under a blank line follows the older lines, so none is lost', () => {
  assert.equal(appendLines('Goal.\n\n## Done when\n\n- one\n- two\n\n## Notes', ['three']), 'Goal.\n\n## Done when\n\n- one\n- two\n- three\n\n## Notes');
});
