// Git in a test file that calls noHooks reads an empty hooks folder, so a push hook the machine sets for real work never judges a
// throwaway repository. The files share one process and their hooks all run at its start and end, so the first caller sets the
// environment and the last one puts it back: two files that each saved and restored it left the second one's copy behind.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const KEYS = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];
let users = 0, had = {};

export function noHooks({ before, after }) {
  before(() => {
    if (users++) return;
    had = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: mkdtempSync(join(tmpdir(), 'of-no-hooks-')) });
  });
  after(() => {
    if (--users) return;
    for (const k of KEYS) { if (had[k] === undefined) delete process.env[k]; else process.env[k] = had[k]; }
  });
}
