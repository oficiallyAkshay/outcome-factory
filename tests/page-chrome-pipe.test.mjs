// A page load's browser leaves no open pipe behind: a helper process of Chrome keeps the error pipe it was given after the browser
// itself is killed, and the engine (or the test process) then held one pipe for each load (2026-12-27, macOS CI: "1 PipeWrap
// resource is still open" after tests/page-loads.test.mjs). A stand-in browser here names a debugging address no one answers,
// and leaves a child of its own that holds its error pipe for 3 s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromeLoad } from '../src/page-chrome.mjs';

const pipes = () => process.getActiveResourcesInfo().filter(r => r === 'PipeWrap').length;

test('a page load whose browser leaves a helper holding its error pipe ends with no pipe open', { skip: process.platform === 'win32' && 'a shell script stands in for the browser' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-pipe-'));
  const fake = join(dir, 'chrome');
  // the helper: a child that keeps the browser's stderr for 3 s; then the line a browser writes when its port is open
  writeFileSync(fake, `#!/bin/sh\n${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 3000)" &\necho "DevTools listening on ws://127.0.0.1:9/devtools/browser/x" >&2\nsleep 30\n`);
  chmodSync(fake, 0o755);
  const before = pipes();
  try {
    await assert.rejects(chromeLoad(fake, { ms: 5000 })('http://127.0.0.1:9/', {}));
    assert.equal(pipes(), before, 'no pipe of the browser stays open once the load has ended');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
