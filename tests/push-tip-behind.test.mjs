// A job's push refused with git's "a pushed branch tip is behind its remote counterpart" was read as a push-check fault
// (no cause, unknown). It is a moved branch, and now ends with its own cause code, push-tip-behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nonFastForward } from '../adapters/agent/cells.mjs';
import { PUSH_REFUSED, PUSH_BEHIND } from '../adapters/agent/remote.mjs';
import { CODES } from '../src/fault-record.mjs';

const TOLD = [
  '[cell] job failed: the job\'s commits could not be pushed to of/b-example: hint: Updates were rejected because a pushed branch tip is behind its remote',
  'hint: counterpart. If you want to integrate the remote changes, use \'git pull\'',
  'hint: before pushing again. hint: See the \'Note about fast-forwards\' in \'git push --help\' for details.',
].join('\n');

test('the refused push of the run record is a moved branch, not a push-check fault', () => {
  assert.ok(PUSH_REFUSED.test(TOLD));
  assert.ok(PUSH_BEHIND.test(TOLD.replace('remote\nhint:', 'remote hint:')));
  assert.ok(nonFastForward(TOLD.replace('remote\nhint:', 'remote hint:')));
  assert.equal(nonFastForward('prepush: 1 fault(s)'), false);
});

test('the cause push-tip-behind is listed as an engine fault', () => {
  assert.equal(CODES['push-tip-behind'].engine, true);
});
